export const MAX_WS_FRAME_BYTES = 900 * 1024;
export const BRIDGE_RECONNECT_GRACE_MS = 5_000;
export const RPC_TIMEOUT_MS = 120_000;
export const CHUNK_TTL_MS = 30_000;
export const MAX_ASSEMBLED_BYTES = 20 * 1024 * 1024;

export const ERR_BRIDGE_OFFLINE = -32001;
export const ERR_RPC_TIMEOUT = -32002;
export const ERR_BRIDGE_DISCONNECTED = -32003;
export const ERR_LOCAL_PROCESS = -32004;
export const ERR_POLICY_DENIED = -32005;

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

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
      error?: RpcError;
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

export type ChunkMessage = Extract<WireMessage, { type: "chunk" }>;

const encoder = new TextEncoder();

export function byteLengthUtf8(value: string): number {
  return encoder.encode(value).length;
}

// Upper bound on the JSON-escaped byte cost of a single code point, so each
// emitted frame stays under MAX_WS_FRAME_BYTES after JSON.stringify escaping.
function escapedByteCost(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp < 0x20) return 6;
  if (cp === 0x22 || cp === 0x5c) return 2;
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

export function encodeWithChunking(msg: WireMessage, transferId: string): string[] {
  const raw = JSON.stringify(msg);
  if (byteLengthUtf8(raw) <= MAX_WS_FRAME_BYTES) return [raw];

  const budget = MAX_WS_FRAME_BYTES - 1024;
  const parts: string[] = [];
  let current = "";
  let used = 0;
  for (const ch of raw) {
    const cost = escapedByteCost(ch);
    if (used + cost > budget && current.length > 0) {
      parts.push(current);
      current = "";
      used = 0;
    }
    current += ch;
    used += cost;
  }
  if (current.length > 0) parts.push(current);

  return parts.map((data, index) =>
    JSON.stringify({ type: "chunk", transferId, index, total: parts.length, data }),
  );
}

interface ChunkBuffer {
  total: number;
  chunks: string[];
  received: number;
  totalBytes: number;
  createdAt: number;
}

export class ChunkAssembler {
  private readonly buffers = new Map<string, ChunkBuffer>();

  constructor(
    private readonly ttlMs: number = CHUNK_TTL_MS,
    private readonly maxTotalBytes: number = MAX_ASSEMBLED_BYTES,
  ) {}

  add(msg: ChunkMessage): WireMessage | null {
    this.prune();
    let buf = this.buffers.get(msg.transferId);
    if (!buf) {
      buf = {
        total: msg.total,
        chunks: new Array(msg.total),
        received: 0,
        totalBytes: 0,
        createdAt: Date.now(),
      };
      this.buffers.set(msg.transferId, buf);
    }
    if (buf.total !== msg.total) {
      this.buffers.delete(msg.transferId);
      return null;
    }
    if (msg.index < 0 || msg.index >= buf.total || buf.chunks[msg.index] !== undefined) return null;
    buf.totalBytes += byteLengthUtf8(msg.data);
    if (buf.totalBytes > this.maxTotalBytes) {
      this.buffers.delete(msg.transferId);
      return null;
    }
    buf.chunks[msg.index] = msg.data;
    buf.received += 1;
    if (buf.received < buf.total) return null;

    this.buffers.delete(msg.transferId);
    return JSON.parse(buf.chunks.join("")) as WireMessage;
  }

  private prune(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [id, buf] of this.buffers) {
      if (buf.createdAt < cutoff) this.buffers.delete(id);
    }
  }
}
