export const MAX_WS_FRAME_BYTES = 900 * 1024; // 900 KB (below Cloudflare 1 MiB WS limit)
export const MAX_CHUNK_DATA_BYTES = 820 * 1024; // Leaves room for JSON wrapper & escaping
export const MAX_ASSEMBLED_BYTES = 20 * 1024 * 1024; // 20 MiB OOM guard

export const BRIDGE_RECONNECT_GRACE_MS = 5_000;
export const RPC_TIMEOUT_MS = 120_000;
export const CHUNK_TTL_MS = 30_000;
export const SSE_KEEPALIVE_MS = 15_000;

export const RPC_ERR_BRIDGE_OFFLINE = -32001;
export const RPC_ERR_TIMEOUT = -32002;
export const RPC_ERR_DISCONNECTED = -32003;
export const RPC_ERR_LOCAL_MCP = -32004;
export const RPC_ERR_POLICY_DENIED = -32005;

export type WireMessage =
  | {
      type: "hello";
      deviceId: string;
      bridgeVersion: string;
      serverInfo: { name: string; version: string };
      capabilities: Record<string, unknown>;
      instructions?: string;
    }
  | {
      type: "hello_ack";
      deviceId: string;
      acceptedAt: number;
    }
  | {
      type: "rpc_request";
      reqId: string;
      method: string;
      params?: Record<string, unknown>;
      meta?: {
        clientId?: string;
        scope?: string;
        sessionId?: string;
      };
    }
  | {
      type: "rpc_response";
      reqId: string;
      result?: unknown;
      error?: { code: number; message: string; data?: unknown };
    }
  | {
      type: "rpc_cancel";
      reqId: string;
      reason: string;
    }
  | {
      type: "otp_challenge";
      challengeId: string;
      otp: string;
      clientName: string;
      clientId: string;
      requesterIp: string;
      expiresInSec: number;
    }
  | {
      type: "otp_ack";
      challengeId: string;
      displayedAt: number;
    }
  | {
      type: "chunk";
      transferId: string;
      index: number;
      total: number;
      data: string;
    };

const encoder = new TextEncoder();

function utf8ByteLength(str: string): number {
  return encoder.encode(str).byteLength;
}

/**
 * Splits a string into slices whose UTF-8 byte length does not exceed maxBytes,
 * without splitting UTF-16 surrogate pairs.
 */
function splitStringByUtf8Bytes(input: string, maxBytes: number): string[] {
  if (utf8ByteLength(input) <= maxBytes) {
    return [input];
  }

  const slices: string[] = [];
  let start = 0;

  while (start < input.length) {
    // Upper-bound character count: 1 char >= 1 UTF-8 byte, so start + maxBytes is safe max
    let end = Math.min(input.length, start + maxBytes);
    // Avoid splitting a UTF-16 surrogate pair
    if (end < input.length) {
      const code = input.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1;
      }
    }

    let candidate = input.slice(start, end);
    let bytes = utf8ByteLength(candidate);

    while (bytes > maxBytes && end > start + 1) {
      // Shrink proportionally based on excess bytes
      const ratio = maxBytes / bytes;
      end = Math.max(start + 1, start + Math.floor((end - start) * ratio * 0.95));
      if (end < input.length) {
        const code = input.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff && end > start + 1) {
          end -= 1;
        }
      }
      candidate = input.slice(start, end);
      bytes = utf8ByteLength(candidate);
    }

    slices.push(candidate);
    start = end;
  }

  return slices;
}

/**
 * Encodes a WireMessage into one or more JSON frames, automatically chunking
 * payloads that exceed MAX_WS_FRAME_BYTES.
 */
export function encodeWithChunking(msg: WireMessage): string[] {
  const raw = JSON.stringify(msg);
  if (utf8ByteLength(raw) <= MAX_WS_FRAME_BYTES) {
    return [raw];
  }

  const parts = splitStringByUtf8Bytes(raw, MAX_CHUNK_DATA_BYTES);
  const transferId = crypto.randomUUID();
  const total = parts.length;

  return parts.map((data, index) =>
    JSON.stringify({
      type: "chunk",
      transferId,
      index,
      total,
      data,
    } satisfies WireMessage)
  );
}

interface ChunkAssembly {
  chunks: Array<string | undefined>;
  received: number;
  total: number;
  totalBytes: number;
  createdAt: number;
}

export class ChunkAssembler {
  private readonly buffers = new Map<string, ChunkAssembly>();
  private readonly ttlMs: number;
  private readonly maxTotalBytes: number;

  constructor(
    ttlMs: number = CHUNK_TTL_MS,
    maxTotalBytes: number = MAX_ASSEMBLED_BYTES
  ) {
    this.ttlMs = ttlMs;
    this.maxTotalBytes = maxTotalBytes;
  }

  pruneExpired(now: number = Date.now()): void {
    for (const [id, entry] of this.buffers.entries()) {
      if (now - entry.createdAt > this.ttlMs) {
        this.buffers.delete(id);
      }
    }
  }

  /**
   * Processes a raw WebSocket text frame. Returns the assembled WireMessage if
   * complete, or null if waiting for more chunks.
   */
  pushFrame(rawFrame: string, now: number = Date.now()): WireMessage | null {
    this.pruneExpired(now);

    const parsed = JSON.parse(rawFrame) as WireMessage;
    if (parsed.type !== "chunk") {
      return parsed;
    }

    const { transferId, index, total, data } = parsed;
    if (
      !transferId ||
      !Number.isInteger(index) ||
      !Number.isInteger(total) ||
      total <= 0 ||
      index < 0 ||
      index >= total ||
      typeof data !== "string"
    ) {
      throw new Error("Invalid chunk frame");
    }

    let entry = this.buffers.get(transferId);
    if (!entry) {
      entry = {
        chunks: new Array<string | undefined>(total),
        received: 0,
        total,
        totalBytes: 0,
        createdAt: now,
      };
      this.buffers.set(transferId, entry);
    }

    if (entry.total !== total) {
      this.buffers.delete(transferId);
      throw new Error("Mismatched chunk total");
    }

    if (entry.chunks[index] === undefined) {
      entry.totalBytes += utf8ByteLength(data);
      if (entry.totalBytes > this.maxTotalBytes) {
        this.buffers.delete(transferId);
        throw new Error("Assembled message exceeds maximum allowed size");
      }
      entry.chunks[index] = data;
      entry.received += 1;
    }

    if (entry.received < entry.total) {
      return null;
    }

    this.buffers.delete(transferId);
    const fullRaw = entry.chunks.join("");
    return JSON.parse(fullRaw) as WireMessage;
  }

  get pendingCount(): number {
    return this.buffers.size;
  }
}
