import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types.js";

type KvRow = {
  key: string;
  value: string;
  expires_at: number | null;
};

type KvListRow = {
  key: string;
  expires_at: number | null;
};

const textDecoder = new TextDecoder();

/**
 * SQLite-backed Durable Object implementing a KVNamespace-compatible store
 * (`get`, `put`, `delete`, `list`) with TTL expiration and strong consistency.
 */
export class OAuthStoreDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv_entries (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        expires_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_kv_expires_at ON kv_entries(expires_at);
    `);
  }

  private pruneExpired(now: number): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM kv_entries WHERE expires_at IS NOT NULL AND expires_at <= ?",
      now
    );
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const url = new URL(request.url);
    const now = Date.now();

    if (url.pathname === "/get") {
      const { key } = (await request.json()) as { key: string };
      const cursor = this.ctx.storage.sql.exec<KvRow>(
        "SELECT key, value, expires_at FROM kv_entries WHERE key = ?",
        key
      );
      const rows = cursor.toArray();
      if (rows.length === 0) {
        return Response.json({ found: false, value: null });
      }
      const row = rows[0];
      if (row.expires_at !== null && row.expires_at <= now) {
        this.ctx.storage.sql.exec("DELETE FROM kv_entries WHERE key = ?", key);
        return Response.json({ found: false, value: null });
      }
      return Response.json({ found: true, value: row.value });
    }

    if (url.pathname === "/put") {
      const body = (await request.json()) as {
        key: string;
        value: string;
        expirationTtl?: number;
        expiration?: number;
      };
      this.pruneExpired(now);
      const expiresAt =
        typeof body.expirationTtl === "number"
          ? now + body.expirationTtl * 1000
          : typeof body.expiration === "number"
            ? body.expiration * 1000
            : null;

      this.ctx.storage.sql.exec(
        `INSERT INTO kv_entries (key, value, expires_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
        body.key,
        body.value,
        expiresAt
      );
      return Response.json({ ok: true });
    }

    if (url.pathname === "/delete") {
      const { key } = (await request.json()) as { key: string };
      this.ctx.storage.sql.exec("DELETE FROM kv_entries WHERE key = ?", key);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/list") {
      const body = (await request.json()) as {
        prefix?: string;
        limit?: number;
        cursor?: string;
      };
      this.pruneExpired(now);

      const rawLimit = typeof body.limit === "number" ? Math.floor(body.limit) : 1000;
      const limit = Math.max(1, Math.min(1000, rawLimit));
      const prefix = body.prefix ?? "";
      const cursor = body.cursor ?? "";

      const clauses: string[] = [];
      const params: unknown[] = [];

      if (prefix.length > 0) {
        clauses.push("SUBSTR(key, 1, LENGTH(?)) = ?");
        params.push(prefix, prefix);
      }
      if (cursor.length > 0) {
        clauses.push("key > ?");
        params.push(cursor);
      }

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      params.push(limit + 1);

      const rows = this.ctx.storage.sql
        .exec<KvListRow>(
          `SELECT key, expires_at FROM kv_entries ${whereSql} ORDER BY key ASC LIMIT ?`,
          ...params
        )
        .toArray();

      const listComplete = rows.length <= limit;
      if (!listComplete) {
        rows.pop();
      }
      const nextCursor =
        !listComplete && rows.length > 0 ? rows[rows.length - 1].key : undefined;

      return Response.json({
        keys: rows.map((r) => ({
          name: r.key,
          ...(r.expires_at !== null
            ? { expiration: Math.floor(r.expires_at / 1000) }
            : {}),
        })),
        list_complete: listComplete,
        ...(nextCursor !== undefined ? { cursor: nextCursor } : {}),
        cacheStatus: null,
      });
    }

    return new Response("Not Found", { status: 404 });
  }
}

async function normalizePutValue(
  value: string | ArrayBuffer | ArrayBufferView | ReadableStream
): Promise<string> {
  if (typeof value === "string") return value;
  if (value instanceof ArrayBuffer) return textDecoder.decode(value);
  if (ArrayBuffer.isView(value)) {
    return textDecoder.decode(
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    );
  }
  return await new Response(value).text();
}

/**
 * Wraps the singleton OAuthStoreDO in a KVNamespace-compatible interface
 * for @cloudflare/workers-oauth-provider and auth-verify/oauth helpers.
 */
export function createDurableObjectKvAdapter(
  ns: DurableObjectNamespace
): KVNamespace {
  const getStub = () => ns.get(ns.idFromName("global"));

  const post = async <T>(path: string, payload: unknown): Promise<T> => {
    const resp = await getStub().fetch(`https://do.internal${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      throw new Error(`OAuthStoreDO ${path} failed with status ${resp.status}`);
    }
    return (await resp.json()) as T;
  };

  const adapter = {
    async get(
      key: string,
      options?: unknown
    ): Promise<unknown> {
      const res = await post<{ found: boolean; value: string | null }>("/get", {
        key,
      });
      if (!res.found || res.value === null) return null;

      const mode =
        typeof options === "string"
          ? options
          : typeof options === "object" && options !== null && "type" in options
            ? (options as { type?: string }).type
            : "text";

      if (mode === "json") {
        return JSON.parse(res.value);
      }
      return res.value;
    },

    async put(
      key: string,
      value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
      options?: { expirationTtl?: number; expiration?: number }
    ): Promise<void> {
      const str = await normalizePutValue(value);
      await post("/put", {
        key,
        value: str,
        expirationTtl: options?.expirationTtl,
        expiration: options?.expiration,
      });
    },

    async delete(key: string): Promise<void> {
      await post("/delete", { key });
    },

    async list(options?: {
      prefix?: string;
      limit?: number;
      cursor?: string;
    }): Promise<unknown> {
      return await post("/list", {
        prefix: options?.prefix,
        limit: options?.limit,
        cursor: options?.cursor,
      });
    },
  };

  return adapter as unknown as KVNamespace;
}
