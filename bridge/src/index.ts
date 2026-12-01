import process from "node:process";
import { loadConfig } from "./config.js";
import { AuditLogger } from "./audit.js";
import { LocalDcProcess } from "./dc-process.js";
import { ToolPolicy } from "./policy.js";
import { BridgeWsClient } from "./ws-client.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const policy = new ToolPolicy(config.disabledTools, config.allowedTools);
  const audit = new AuditLogger(config.auditLogPath);
  const dc = new LocalDcProcess(config.dcMcpEntry);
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
