import { DurableObject } from "cloudflare:workers";
import {
  BRIDGE_RECONNECT_GRACE_MS,
  ChunkAssembler,
  RPC_ERR_BRIDGE_OFFLINE,
  RPC_ERR_DISCONNECTED,
  RPC_ERR_TIMEOUT,
  RPC_TIMEOUT_MS,
  encodeWithChunking,
  type WireMessage,
} from "./protocol.js";
import type { DeviceHelloInfo, Env } from "./types.js";

interface PendingRpc {
  resolve: (msg: Extract<WireMessage, { type: "rpc_response" }>) => void;
  reject: (err: { code: number; message: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ReconnectWaiter {
  resolve: (ws: WebSocket) => void;
  reject: (err: { code: number; message: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

const textDecoder = new TextDecoder();

export class DeviceRelayDO extends DurableObject<Env> {
  private readonly pendingRequests = new Map<string, PendingRpc>();
  private readonly waiters: ReconnectWaiter[] = [];
  private readonly chunkAssembler = new ChunkAssembler();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS device_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    // Idle keepalive "ping" -> "pong" handled at runtime level without waking DO
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private setMeta(key: string, value: unknown): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO device_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      JSON.stringify(value),
      Date.now()
    );
  }

  private getMeta<T>(key: string): { value: T; updatedAt: number } | null {
    const cursor = this.ctx.storage.sql.exec<{ value: string; updated_at: number }>(
      "SELECT value, updated_at FROM device_meta WHERE key = ? LIMIT 1",
      key
    );
    const rows = cursor.toArray();
    if (rows.length === 0) return null;
    try {
      return {
        value: JSON.parse(rows[0].value) as T,
        updatedAt: rows[0].updated_at,
      };
    } catch {
      return null;
    }
  }

  private getActiveWebSocket(): WebSocket | null {
    const sockets = this.ctx.getWebSockets();
    return sockets.length > 0 ? sockets[0] : null;
  }

  private sendWireMessage(ws: WebSocket, msg: WireMessage): void {
    const frames = encodeWithChunking(msg);
    for (const frame of frames) {
      ws.send(frame);
    }
  }

  private waitForBridgeReconnect(): Promise<WebSocket> {
    const existing = this.getActiveWebSocket();
    if (existing) {
      return Promise.resolve(existing);
    }

    return new Promise<WebSocket>((resolve, reject) => {
      const waiter: ReconnectWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          reject({
            code: RPC_ERR_BRIDGE_OFFLINE,
            message: "Bridge offline: local DesktopCommander is not connected",
          });
        }, BRIDGE_RECONNECT_GRACE_MS),
      };
      this.waiters.push(waiter);
    });
  }

  private flushWaiters(ws: WebSocket): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.resolve(ws);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/internal/connect") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }

      const deviceId = url.searchParams.get("deviceId") || "default";

      // Replace any existing active/zombie connection for single-active guarantee
      for (const oldWs of this.ctx.getWebSockets()) {
        try {
          oldWs.close(4001, "Replaced by newer bridge connection");
        } catch {
          // Ignore close errors on stale sockets
        }
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      this.ctx.acceptWebSocket(server, [deviceId]);
      this.setMeta("last_seen", Date.now());

      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/internal/status") {
      const active = this.getActiveWebSocket() !== null;
      const helloMeta = this.getMeta<DeviceHelloInfo>("hello_info");
      const lastSeenMeta = this.getMeta<number>("last_seen");
      return new Response(
        JSON.stringify({
          online: active,
          lastSeenAt: lastSeenMeta?.value ?? null,
          helloInfo: helloMeta?.value ?? null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (url.pathname === "/internal/otp" && request.method === "POST") {
      const ws = this.getActiveWebSocket();
      if (!ws) {
        return new Response(
          JSON.stringify({ error: "Bridge offline" }),
          { status: 503, headers: { "Content-Type": "application/json" } }
        );
      }
      const payload = (await request.json()) as {
        challengeId: string;
        otp: string;
        clientName: string;
        clientId: string;
        requesterIp: string;
        expiresInSec: number;
      };
      this.sendWireMessage(ws, {
        type: "otp_challenge",
        ...payload,
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.pathname === "/internal/rpc" && request.method === "POST") {
      const body = (await request.json()) as {
        reqId: string;
        method: string;
        params?: Record<string, unknown>;
        meta?: { clientId?: string; scope?: string; sessionId?: string };
        timeoutMs?: number;
      };

      let ws: WebSocket;
      try {
        ws = await this.waitForBridgeReconnect();
      } catch (err) {
        const rpcErr = err as { code: number; message: string };
        return new Response(
          JSON.stringify({ error: rpcErr }),
          { status: 503, headers: { "Content-Type": "application/json" } }
        );
      }

      const timeoutMs = body.timeoutMs ?? RPC_TIMEOUT_MS;

      try {
        const responseMsg = await new Promise<Extract<WireMessage, { type: "rpc_response" }>>(
          (resolve, reject) => {
            const timer = setTimeout(() => {
              this.pendingRequests.delete(body.reqId);
              const currentWs = this.getActiveWebSocket();
              if (currentWs) {
                try {
                  this.sendWireMessage(currentWs, {
                    type: "rpc_cancel",
                    reqId: body.reqId,
                    reason: `Timed out after ${timeoutMs}ms`,
                  });
                } catch {
                  // Ignore cancel send error
                }
              }
              reject({
                code: RPC_ERR_TIMEOUT,
                message: `Tool execution timed out after ${Math.round(timeoutMs / 1000)}s`,
              });
            }, timeoutMs);

            this.pendingRequests.set(body.reqId, { resolve, reject, timer });

            try {
              this.sendWireMessage(ws, {
                type: "rpc_request",
                reqId: body.reqId,
                method: body.method,
                params: body.params,
                meta: body.meta,
              });
            } catch (sendErr) {
              clearTimeout(timer);
              this.pendingRequests.delete(body.reqId);
              reject({
                code: RPC_ERR_DISCONNECTED,
                message: `Failed to send RPC to bridge: ${
                  sendErr instanceof Error ? sendErr.message : String(sendErr)
                }`,
              });
            }
          }
        );

        return new Response(
          JSON.stringify({
            result: responseMsg.result,
            error: responseMsg.error,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      } catch (err) {
        const rpcErr = err as { code: number; message: string };
        return new Response(
          JSON.stringify({ error: rpcErr }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    return new Response("Not Found", { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const raw = typeof message === "string" ? message : textDecoder.decode(message);
    this.setMeta("last_seen", Date.now());

    let msg: WireMessage | null;
    try {
      msg = this.chunkAssembler.pushFrame(raw);
    } catch (err) {
      console.error("Invalid wire frame from bridge:", err);
      return;
    }

    if (!msg) {
      return; // Waiting for remaining chunks
    }

    if (msg.type === "hello") {
      const helloInfo: DeviceHelloInfo = {
        deviceId: msg.deviceId,
        bridgeVersion: msg.bridgeVersion,
        serverInfo: msg.serverInfo,
        capabilities: msg.capabilities,
        instructions: msg.instructions,
      };
      this.setMeta("hello_info", helloInfo);
      this.sendWireMessage(ws, {
        type: "hello_ack",
        deviceId: msg.deviceId,
        acceptedAt: Date.now(),
      });
      this.flushWaiters(ws);
      return;
    }

    if (msg.type === "rpc_response") {
      const pending = this.pendingRequests.get(msg.reqId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(msg.reqId);
        pending.resolve(msg);
      }
      return;
    }

    if (msg.type === "otp_ack") {
      // Acknowledgement logged; no further action needed
      return;
    }
  }

  async webSocketClose(
    _ws: WebSocket,
    _code: number,
    _reason: string,
    _wasClean: boolean
  ): Promise<void> {
    if (this.ctx.getWebSockets().length === 0) {
      for (const [reqId, pending] of this.pendingRequests.entries()) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(reqId);
        pending.reject({
          code: RPC_ERR_DISCONNECTED,
          message: "Bridge disconnected during tool execution",
        });
      }
    }
  }

  async webSocketError(_ws: WebSocket, error: unknown): Promise<void> {
    console.error("Bridge WebSocket error:", error);
  }
}
