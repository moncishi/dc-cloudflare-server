import { promises as fs } from "node:fs";
import path from "node:path";

const SENSITIVE_KEY = /(token|password|secret|key|auth)/i;
const MAX_STRING_CHARS = 200;

export type AuditStatus = "ok" | "error" | "denied";

export interface AuditEntry {
  reqId: string;
  clientId?: string;
  tool?: string;
  argsSummary?: Record<string, unknown>;
  status: AuditStatus;
  durationMs: number;
  resultBytes?: number;
  errorMessage?: string;
}

export class AuditLogger {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  log(entry: AuditEntry): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
    this.queue = this.queue.then(() => this.write(line)).catch(() => {});
  }

  private async write(line: string): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    await fs.appendFile(this.filePath, line, { mode: 0o600 });
  }
}

export function summarizeArgs(args: unknown): Record<string, unknown> | undefined {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  const summary: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (SENSITIVE_KEY.test(key)) {
      summary[key] = "[REDACTED]";
      continue;
    }
    if (typeof value === "string") {
      summary[key] =
        value.length > MAX_STRING_CHARS
          ? `${value.slice(0, MAX_STRING_CHARS)}…[${value.length} chars]`
          : value;
    } else if (value === null || typeof value === "number" || typeof value === "boolean") {
      summary[key] = value;
    } else {
      const json = JSON.stringify(value) ?? "";
      summary[key] =
        json.length > MAX_STRING_CHARS ? `${json.slice(0, MAX_STRING_CHARS)}…[${json.length} chars]` : value;
    }
  }
  return summary;
}

export function byteSize(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return 0;
  }
}
