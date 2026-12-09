import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import sea from "node:sea";

export const BRIDGE_VERSION = "0.2.0";

const DEFAULT_NPX_PACKAGE = "npx:@wonderwhy-er/desktop-commander";

export function isSeaRuntime(): boolean {
  try {
    return sea.isSea();
  } catch {
    return false;
  }
}

function getModuleDir(): string {
  if (isSeaRuntime()) {
    return path.dirname(process.execPath);
  }
  const metaDir = (import.meta as { dirname?: string }).dirname;
  if (metaDir) return metaDir;
  return process.argv[1] ? path.dirname(path.resolve(process.argv[1])) : process.cwd();
}

function resolveDefaultDcEntry(): string {
  if (isSeaRuntime()) {
    const exeDir = path.dirname(process.execPath);
    const seaCandidates = [
      path.resolve(exeDir, "..", "DesktopCommanderMCP", "dist", "index.js"),
      path.resolve(exeDir, "DesktopCommanderMCP", "dist", "index.js"),
    ];
    for (const candidate of seaCandidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return DEFAULT_NPX_PACKAGE;
  }

  const sibling = path.resolve(
    getModuleDir(),
    "..",
    "..",
    "..",
    "DesktopCommanderMCP",
    "dist",
    "index.js",
  );
  return fs.existsSync(sibling) ? sibling : DEFAULT_NPX_PACKAGE;
}

function isNpxEntry(entry: string): boolean {
  return entry === "npx" || entry.startsWith("npx:");
}

export function isHttpEntry(entry: string): boolean {
  return /^https?:\/\//i.test(entry);
}

function parseUpstreamHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const rawJson = process.env.DC_MCP_HEADERS_JSON?.trim();
  if (rawJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new Error("Invalid DC_MCP_HEADERS_JSON: must be a JSON object");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid DC_MCP_HEADERS_JSON: must be a JSON object");
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") headers[k] = v;
    }
  }
  const token = process.env.DC_MCP_TOKEN?.trim();
  if (token && !Object.keys(headers).some((k) => k.toLowerCase() === "x-mcp-token")) {
    headers["X-MCP-Token"] = token;
  }
  return headers;
}

export interface BridgeConfig {
  workerWsUrl: string;
  deviceToken: string;
  deviceId: string;
  dcMcpEntry: string;
  dcMcpHeaders: Record<string, string>;
  disabledTools: string;
  allowedTools: string;
  auditLogPath: string;
}

export function loadConfig(): BridgeConfig {
  tryLoadDotEnv();

  const workerWsUrl = required("WORKER_WS_URL");
  if (!/^wss?:\/\//.test(workerWsUrl)) {
    throw new Error("WORKER_WS_URL must start with ws:// or wss://");
  }
  const deviceToken = required("DEVICE_TOKEN");

  const rawEntry = process.env.DC_MCP_ENTRY?.trim();
  const dcMcpEntry = rawEntry
    ? isNpxEntry(rawEntry) || isHttpEntry(rawEntry)
      ? rawEntry
      : expandHome(rawEntry)
    : resolveDefaultDcEntry();

  return {
    workerWsUrl,
    deviceToken,
    deviceId: process.env.DEVICE_ID?.trim() || "default",
    dcMcpEntry,
    dcMcpHeaders: parseUpstreamHeaders(),
    disabledTools: process.env.DC_DISABLED_TOOLS ?? "set_config_value",
    allowedTools: process.env.DC_ALLOWED_TOOLS ?? "",
    auditLogPath: expandHome(
      process.env.AUDIT_LOG_PATH?.trim() ||
        path.join(os.homedir(), ".dc-cloudflare-bridge", "audit.jsonl"),
    ),
  };
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function tryLoadDotEnv(): void {
  const candidates = [
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "bridge", ".env"),
    path.resolve(path.dirname(process.execPath), ".env"),
    path.resolve(getModuleDir(), "..", ".env"),
  ];
  for (const file of candidates) {
    try {
      process.loadEnvFile(file);
      return;
    } catch {
      // try the next candidate location
    }
  }
}
