import process from "node:process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { LoggingLevel } from "@modelcontextprotocol/sdk/types.js";
import { BRIDGE_VERSION, isHttpEntry, isSeaRuntime } from "./config.js";

const BACKOFF_START_MS = 250;
const BACKOFF_MAX_MS = 5_000;

export interface DcHelloInfo {
  serverInfo: { name: string; version: string };
  capabilities: Record<string, unknown>;
  instructions?: string;
}

export class LocalDcProcess {
  private client: Client | null = null;
  private transport: StdioClientTransport | StreamableHTTPClientTransport | null = null;
  private initPromise: Promise<Client> | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private backoffMs = BACKOFF_START_MS;
  private stopped = false;

  constructor(
    private readonly entry: string,
    private readonly headers: Record<string, string> = {},
  ) {}

  helloInfo(): DcHelloInfo | null {
    if (!this.client) return null;
    const version = this.client.getServerVersion();
    if (!version) return null;
    const info: DcHelloInfo = {
      serverInfo: { name: version.name, version: version.version },
      capabilities: (this.client.getServerCapabilities() ?? {}) as Record<string, unknown>,
    };
    const instructions = this.client.getInstructions();
    if (instructions) info.instructions = instructions;
    return info;
  }

  ensureReady(): Promise<Client> {
    if (this.stopped) return Promise.reject(new Error("bridge is shutting down"));
    if (this.client) return Promise.resolve(this.client);
    if (!this.initPromise) {
      this.initPromise = this.start().finally(() => {
        this.initPromise = null;
      });
    }
    return this.initPromise;
  }

  async listTools() {
    const client = await this.ensureReady();
    return client.listTools();
  }

  async callTool(name: string, args: Record<string, unknown> | undefined) {
    const client = await this.ensureReady();
    return client.callTool({ name, arguments: args ?? {} });
  }

  async listResources() {
    const client = await this.ensureReady();
    return client.listResources();
  }

  async readResource(uri: string) {
    const client = await this.ensureReady();
    return client.readResource({ uri });
  }

  async listResourceTemplates() {
    const client = await this.ensureReady();
    return client.listResourceTemplates();
  }

  async listPrompts() {
    const client = await this.ensureReady();
    return client.listPrompts();
  }

  async getPrompt(name: string, args: Record<string, unknown> | undefined) {
    const client = await this.ensureReady();
    return client.getPrompt({
      name,
      arguments: args as Record<string, string> | undefined,
    });
  }

  async setLoggingLevel(level: string) {
    const client = await this.ensureReady();
    return client.setLoggingLevel(level as LoggingLevel);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const client = this.client;
    this.client = null;
    this.transport = null;
    if (client) await client.close().catch(() => {});
  }

  private createTransport(): StdioClientTransport | StreamableHTTPClientTransport {
    if (isHttpEntry(this.entry)) {
      const url = new URL(this.entry);
      const hasHeaders = Object.keys(this.headers).length > 0;
      return new StreamableHTTPClientTransport(
        url,
        hasHeaders ? { requestInit: { headers: this.headers } } : undefined,
      );
    }

    const isNpx = this.entry === "npx" || this.entry.startsWith("npx:");
    const pkg =
      this.entry === "npx"
        ? "@wonderwhy-er/desktop-commander"
        : this.entry.slice(4).trim() || "@wonderwhy-er/desktop-commander";
    const nodeBin =
      process.env.DC_NODE_BIN?.trim() || (isSeaRuntime() ? "node" : process.execPath);
    const command = isNpx
      ? process.platform === "win32"
        ? "npx.cmd"
        : "npx"
      : nodeBin;
    const args = isNpx ? ["-y", pkg] : [this.entry];

    return new StdioClientTransport({
      command,
      args,
      env: { ...childEnv(), DC_REMOTE_DEVICE: "true" },
      stderr: "inherit",
    });
  }

  private async start(): Promise<Client> {
    const transport = this.createTransport();
    const client = new Client(
      { name: "dc-cloudflare-bridge", version: BRIDGE_VERSION },
      { capabilities: {} },
    );
    client.onclose = () => this.handleExit();

    try {
      await client.connect(transport);
      await client.listTools();
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }

    this.client = client;
    this.transport = transport;
    this.backoffMs = BACKOFF_START_MS;
    return client;
  }

  private handleExit(): void {
    if (this.stopped) return;
    this.client = null;
    this.transport = null;

    const delay = Math.round(this.backoffMs * (0.8 + Math.random() * 0.4));
    this.backoffMs = Math.min(this.backoffMs * 2, BACKOFF_MAX_MS);
    console.error(`[bridge] local MCP upstream disconnected, respawning in ${delay}ms`);

    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.ensureReady().catch((err) => {
        console.error(`[bridge] respawn failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, delay);
  }
}

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}
