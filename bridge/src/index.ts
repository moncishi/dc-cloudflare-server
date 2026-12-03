import process from "node:process";
import { BRIDGE_VERSION, loadConfig } from "./config.js";
import { AuditLogger } from "./audit.js";
import { LocalDcProcess } from "./dc-process.js";
import { ToolPolicy } from "./policy.js";
import { BridgeWsClient } from "./ws-client.js";

function printHelp(): void {
  console.log(`dc-cloudflare-bridge v${BRIDGE_VERSION}

Usage:
  dc-cloudflare-bridge [--version | -v] [--help | -h]

Config (.env lookup order):
  1. ./.env
  2. ./bridge/.env
  3. <binary-dir>/.env

Required environment variables:
  WORKER_WS_URL      e.g. wss://dc.monci.top/device/connect
  DEVICE_TOKEN       Shared device token configured on the Worker

Optional environment variables:
  DEVICE_ID            Device identifier (default: default)
  DC_MCP_ENTRY         Local dist/index.js, npx:<pkg>, or http(s)://... Streamable HTTP MCP URL
  DC_MCP_TOKEN         Optional X-MCP-Token header value for HTTP MCP upstream
  DC_MCP_HEADERS_JSON  Optional JSON object of custom headers for HTTP MCP upstream
  DC_DISABLED_TOOLS    Comma-separated blocked tools (default: set_config_value)
  DC_ALLOWED_TOOLS     Comma-separated allowlist (empty = allow all non-disabled)
  AUDIT_LOG_PATH       Audit log file path (default: ~/.dc-cloudflare-bridge/audit.jsonl)`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--version") || args.includes("-v")) {
    console.log(`dc-cloudflare-bridge v${BRIDGE_VERSION}`);
    return;
  }
  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    return;
  }

  const config = loadConfig();
  const policy = new ToolPolicy(config.disabledTools, config.allowedTools);
  const audit = new AuditLogger(config.auditLogPath);
  const dc = new LocalDcProcess(config.dcMcpEntry, config.dcMcpHeaders);
  const client = new BridgeWsClient({ config, dc, policy, audit });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[bridge] received ${signal}, shutting down`);
    client.stop();
    void dc.stop().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  if (process.platform === "win32") {
    process.on("SIGBREAK", () => shutdown("SIGBREAK"));
  }

  console.log(
    `[bridge] starting: entry=${config.dcMcpEntry} device=${config.deviceId} disabled=[${config.disabledTools}] allowed=[${config.allowedTools || "*"}]`,
  );
  client.start();
}

main().catch((err) => {
  console.error(`[bridge] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
