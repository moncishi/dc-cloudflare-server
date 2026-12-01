import { randomUUID } from "node:crypto";
import process from "node:process";
import { EnvHttpProxyAgent, WebSocket, type Dispatcher } from "undici";
import { BRIDGE_VERSION } from "./config.js";
import type { BridgeConfig } from "./config.js";
import type { LocalDcProcess } from "./dc-process.js";
import type { ToolPolicy } from "./policy.js";
import { byteSize, summarizeArgs } from "./audit.js";
import type { AuditLogger } from "./audit.js";
import { displayOtpChallenge } from "./otp-display.js";
import {
  ChunkAssembler,
  ERR_LOCAL_PROCESS,
  ERR_POLICY_DENIED,
  encodeWithChunking,
} from "./protocol.js";
import type { RpcError, WireMessage } from "./protocol.js";

const PING_INTERVAL_MS = 25_000;
const PONG_TIMEOUT_MS = 10_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const REPLACED_BACKOFF_MS = 30_000;
const WS_OPEN = 1;
const WS_CLOSE_REPLACED = 4001;

export interface WsClientDeps {
  config: BridgeConfig;
  dc: LocalDcProcess;
  policy: ToolPolicy;
  audit: AuditLogger;
}

export class BridgeWsClient {
  private ws: WebSocket | null = null;
  private readonly assembler = new ChunkAssembler();
  private pingTimer: NodeJS.Timeout | null = null;
  private pongTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private awaitingPong = false;
  private backoffMs = RECONNECT_BASE_MS;
  private stopped = false;
  private proxy: Dispatcher | undefined;

  constructor(private readonly deps: WsClientDeps) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState === WS_OPEN) ws.close(1000, "bridge shutting down");
  }

  private connect(): void {
    if (this.stopped) return;
    const url = this.buildUrl();
    console.log(`[bridge] connecting to ${url.toString()}`);
    const ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${this.deps.config.deviceToken}` },
      dispatcher: this.proxyDispatcher(),
    });

    ws.addEventListener("open", () => this.handleOpen(ws));
    ws.addEventListener("message", (event) => this.handleRawMessage(ws, event.data));
    ws.addEventListener("close", (event) => this.handleClose(ws, event.code, event.reason));
    ws.addEventListener("error", (event) => {
      const message = event instanceof ErrorEvent ? event.message : "websocket error";
      console.error(`[bridge] websocket error: ${message}`);
    });
  }

  private handleOpen(ws: WebSocket): void {
    this.ws = ws;
    this.backoffMs = RECONNECT_BASE_MS;
    console.log(`[bridge] websocket connected (device ${this.deps.config.deviceId})`);
    void this.sendHello(ws);
    this.startHeartbeat(ws);
  }

  private async sendHello(ws: WebSocket): Promise<void> {
    let info = this.deps.dc.helloInfo();
    if (!info) {
      try {
        await this.deps.dc.ensureReady();
        info = this.deps.dc.helloInfo();
      } catch (err) {
        console.error(`[bridge] local MCP not ready: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const hello: WireMessage = {
      type: "hello",
      deviceId: this.deps.config.deviceId,
      bridgeVersion: BRIDGE_VERSION,
      serverInfo: info?.serverInfo ?? { name: "desktop-commander", version: "unknown" },
      capabilities: info?.capabilities ?? {},
    };
    if (info?.instructions) hello.instructions = info.instructions;
    this.send(ws, hello);
  }

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat();
    this.awaitingPong = false;
    this.pingTimer = setInterval(() => {
      if (this.awaitingPong || ws.readyState !== WS_OPEN) return;
      this.awaitingPong = true;
      ws.send("ping");
      this.pongTimer = setTimeout(() => {
        console.error("[bridge] pong timeout, reconnecting");
        ws.close();
      }, PONG_TIMEOUT_MS);
    }, PING_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private handleRawMessage(ws: WebSocket, data: unknown): void {
    if (ws !== this.ws) return;
    const text = typeof data === "string" ? data : decodeData(data);
    if (text === null) return;

    if (text === "pong") {
      this.awaitingPong = false;
      if (this.pongTimer) {
        clearTimeout(this.pongTimer);
        this.pongTimer = null;
      }
      return;
    }

    let msg: WireMessage;
    try {
      msg = JSON.parse(text) as WireMessage;
    } catch {
      return;
    }

    if (msg.type === "chunk") {
      const assembled = this.assembler.add(msg);
      if (assembled) this.handleMessage(ws, assembled);
      return;
    }
    this.handleMessage(ws, msg);
  }

  private handleMessage(ws: WebSocket, msg: WireMessage): void {
    switch (msg.type) {
      case "hello_ack":
        console.log(`[bridge] relay accepted hello at ${new Date(msg.acceptedAt).toISOString()}`);
        return;
      case "otp_challenge": {
        const displayedAt = displayOtpChallenge(msg);
        this.send(ws, { type: "otp_ack", challengeId: msg.challengeId, displayedAt });
        return;
      }
      case "rpc_cancel":
        console.warn(`[bridge] rpc ${msg.reqId} cancelled by relay: ${msg.reason}`);
        return;
      case "rpc_request":
        void this.handleRpcRequest(ws, msg);
        return;
      default:
        return;
    }
  }

  private async handleRpcRequest(
    ws: WebSocket,
    msg: Extract<WireMessage, { type: "rpc_request" }>,
  ): Promise<void> {
    const started = Date.now();
    const toolName = msg.method === "tools/call" ? extractToolName(msg.params) : undefined;
    const base = { reqId: msg.reqId, clientId: msg.meta?.clientId, tool: toolName };

    if (toolName !== undefined && !this.deps.policy.isAllowed(toolName)) {
      this.deps.audit.log({
        ...base,
        argsSummary: summarizeArgs(msg.params?.arguments ?? msg.params),
        status: "denied",
        durationMs: 0,
        errorMessage: "blocked by local bridge policy",
      });
      this.send(ws, {
        type: "rpc_response",
        reqId: msg.reqId,
        error: {
          code: ERR_POLICY_DENIED,
          message: `Tool execution denied by local bridge policy: ${toolName}`,
        },
      });
      return;
    }

    try {
      const result = await this.execute(msg);
      this.deps.audit.log({
        ...base,
        argsSummary: summarizeArgs(msg.params?.arguments ?? msg.params),
        status: "ok",
        durationMs: Date.now() - started,
        resultBytes: byteSize(result),
      });
      this.send(ws, { type: "rpc_response", reqId: msg.reqId, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const rpcError = extractRpcError(err) ?? {
        code: ERR_LOCAL_PROCESS,
        message: `Local MCP process error: ${message}`,
      };
      this.deps.audit.log({
        ...base,
        status: "error",
        durationMs: Date.now() - started,
        errorMessage: message,
      });
      this.send(ws, { type: "rpc_response", reqId: msg.reqId, error: rpcError });
    }
  }

  private async execute(msg: Extract<WireMessage, { type: "rpc_request" }>): Promise<unknown> {
    const params = (msg.params ?? {}) as Record<string, unknown>;
    const { dc, policy } = this.deps;

    switch (msg.method) {
      case "tools/list": {
        const listed = await dc.listTools();
        return { ...listed, tools: policy.filterTools(listed.tools) };
      }
      case "tools/call": {
        const name = params.name;
        if (typeof name !== "string") throw new Error("tools/call requires params.name");
        return dc.callTool(name, params.arguments as Record<string, unknown> | undefined);
      }
      case "resources/list":
        return dc.listResources();
      case "resources/read":
        return dc.readResource(String(params.uri));
      case "resources/templates/list":
        return dc.listResourceTemplates();
      case "prompts/list":
        return dc.listPrompts();
      case "prompts/get":
        return dc.getPrompt(
          String(params.name),
          params.arguments as Record<string, unknown> | undefined,
        );
      case "logging/setLevel":
        return dc.setLoggingLevel(String(params.level));
      default:
        throw Object.assign(new Error(`Method not supported by bridge: ${msg.method}`), {
          rpcError: { code: -32601, message: `Method not found: ${msg.method}` },
        });
    }
  }

  private send(ws: WebSocket, msg: WireMessage): void {
    if (ws.readyState !== WS_OPEN) return;
    for (const frame of encodeWithChunking(msg, randomUUID())) ws.send(frame);
  }

  private handleClose(ws: WebSocket, code: number, reason: string): void {
    if (this.ws && this.ws !== ws) return;
    this.stopHeartbeat();
    if (this.ws === ws) this.ws = null;
    if (this.stopped) return;

    if (code === WS_CLOSE_REPLACED) {
      console.error(
        "[bridge] connection replaced by another bridge instance with the same DEVICE_ID; retrying in 30s. Check for duplicate bridge processes.",
      );
      this.scheduleReconnect(REPLACED_BACKOFF_MS);
      return;
    }

    console.warn(`[bridge] websocket closed (code ${code}${reason ? `: ${reason}` : ""})`);
    const delay = Math.round(this.backoffMs * (0.8 + Math.random() * 0.4));
    this.backoffMs = Math.min(this.backoffMs * 2, RECONNECT_MAX_MS);
    this.scheduleReconnect(delay);
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.stopped) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  private buildUrl(): URL {
    const url = new URL(this.deps.config.workerWsUrl);
    if (!url.searchParams.has("deviceId")) {
      url.searchParams.set("deviceId", this.deps.config.deviceId);
    }
    return url;
  }

  private proxyDispatcher(): Dispatcher | undefined {
    if (this.proxy) return this.proxy;
    const env = process.env;
    const hasProxy = Boolean(
      env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy,
    );
    if (hasProxy) this.proxy = new EnvHttpProxyAgent();
    return this.proxy;
  }
}

function extractToolName(params: Record<string, unknown> | undefined): string | undefined {
  const name = params?.name;
  return typeof name === "string" ? name : undefined;
}

function extractRpcError(err: unknown): RpcError | null {
  if (err && typeof err === "object" && "rpcError" in err) {
    return (err as { rpcError: RpcError }).rpcError;
  }
  return null;
}

function decodeData(data: unknown): string | null {
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return null;
}
