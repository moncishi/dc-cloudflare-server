#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";

// --- 1. ToolPolicy logic (mirrors bridge/src/policy.ts) ---
class ToolPolicy {
  constructor(disabledRaw, allowedRaw) {
    this.disabled = parseList(disabledRaw);
    this.allowed = parseList(allowedRaw);
  }
  isAllowed(toolName) {
    if (this.disabled.has(toolName)) return false;
    return this.allowed.size === 0 || this.allowed.has(toolName);
  }
  filterTools(tools) {
    return tools.filter((t) => this.isAllowed(t.name));
  }
}
function parseList(raw) {
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
}

// --- 2. Chunking protocol (mirrors worker/src/protocol.ts & bridge/src/protocol.ts) ---
const CHUNK_THRESHOLD = 900 * 1024;
function encodeWithChunking(msg, msgId = crypto.randomUUID()) {
  const json = JSON.stringify(msg);
  if (Buffer.byteLength(json, "utf8") <= CHUNK_THRESHOLD) {
    return [json];
  }
  const frames = [];
  const total = Math.ceil(json.length / CHUNK_THRESHOLD);
  for (let index = 0; index < total; index++) {
    const data = json.slice(index * CHUNK_THRESHOLD, (index + 1) * CHUNK_THRESHOLD);
    frames.push(JSON.stringify({ type: "chunk", msgId, index, total, data }));
  }
  return frames;
}

class ChunkAssembler {
  constructor() {
    this.buffers = new Map();
  }
  pushFrame(raw) {
    const parsed = JSON.parse(raw);
    if (parsed.type !== "chunk") return parsed;
    let entry = this.buffers.get(parsed.msgId);
    if (!entry) {
      entry = { total: parsed.total, parts: new Array(parsed.total), received: 0 };
      this.buffers.set(parsed.msgId, entry);
    }
    if (entry.parts[parsed.index] === undefined) {
      entry.parts[parsed.index] = parsed.data;
      entry.received++;
    }
    if (entry.received === entry.total) {
      this.buffers.delete(parsed.msgId);
      return JSON.parse(entry.parts.join(""));
    }
    return null;
  }
}

// --- 3. Multi-device routing & token resolution (mirrors worker/src/index.ts & mcp-handler.ts) ---
function extractDeviceId(pathname) {
  const match = pathname.match(/^\/d\/([^/]+)\/mcp\/?$/);
  if (match && match[1]) return decodeURIComponent(match[1]);
  return "default";
}

function resolveExpectedDeviceToken(env, deviceId) {
  const rawMap = env.DEVICE_TOKENS_JSON?.trim();
  if (rawMap) {
    try {
      const parsed = JSON.parse(rawMap);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const candidate = parsed[deviceId];
        if (typeof candidate === "string" && candidate.trim()) {
          return candidate.trim();
        }
      }
    } catch {
      // ignore invalid JSON
    }
  }
  return env.DEVICE_TOKEN?.trim() || null;
}

const tests = [
  [
    "ToolPolicy: disabled list overrides allowlist and default allow-all",
    () => {
      const defaultPolicy = new ToolPolicy("set_config_value", "");
      assert.equal(defaultPolicy.isAllowed("list_directory"), true);
      assert.equal(defaultPolicy.isAllowed("set_config_value"), false);

      const strictPolicy = new ToolPolicy("set_config_value,execute_command", "list_directory,execute_command");
      assert.equal(strictPolicy.isAllowed("list_directory"), true);
      assert.equal(strictPolicy.isAllowed("execute_command"), false);
      assert.equal(strictPolicy.isAllowed("read_file"), false);

      const filtered = strictPolicy.filterTools([
        { name: "list_directory" },
        { name: "execute_command" },
        { name: "read_file" },
      ]);
      assert.deepEqual(filtered, [{ name: "list_directory" }]);
    },
  ],
  [
    "Chunking: small payload stays single frame, >900KB splits and reassembles cleanly",
    () => {
      const small = { type: "rpc_response", reqId: "1", result: { ok: true } };
      const smallFrames = encodeWithChunking(small, "m1");
      assert.equal(smallFrames.length, 1);

      const bigText = "A".repeat(1_200_000);
      const big = { type: "rpc_response", reqId: "2", result: { content: bigText } };
      const bigFrames = encodeWithChunking(big, "m2");
      assert.equal(bigFrames.length, 2);

      const assembler = new ChunkAssembler();
      assert.equal(assembler.pushFrame(bigFrames[1]), null); // out-of-order test
      const out = assembler.pushFrame(bigFrames[0]);
      assert.equal(out.reqId, "2");
      assert.equal(out.result.content.length, 1_200_000);
    },
  ],
  [
    "Multi-device routing: extractDeviceId parses /d/<id>/mcp and falls back to default",
    () => {
      assert.equal(extractDeviceId("/mcp"), "default");
      assert.equal(extractDeviceId("/d/pc2/mcp"), "pc2");
      assert.equal(extractDeviceId("/d/win-home/mcp/"), "win-home");
      assert.equal(extractDeviceId("/d/my%20mac/mcp"), "my mac");
    },
  ],
  [
    "Multi-device token resolution: DEVICE_TOKENS_JSON overrides DEVICE_TOKEN per device",
    () => {
      const env = {
        DEVICE_TOKEN: "default-shared-token",
        DEVICE_TOKENS_JSON: JSON.stringify({ pc2: "token-pc2", "other-mcp": "token-other" }),
      };
      assert.equal(resolveExpectedDeviceToken(env, "default"), "default-shared-token");
      assert.equal(resolveExpectedDeviceToken(env, "pc2"), "token-pc2");
      assert.equal(resolveExpectedDeviceToken(env, "other-mcp"), "token-other");
      assert.equal(resolveExpectedDeviceToken(env, "unknown"), "default-shared-token");
    },
  ],
];

let passed = 0;
for (const [name, fn] of tests) {
  fn();
  passed++;
  console.log(`PASS: ${name}`);
}
console.log(`\nAll ${passed}/${tests.length} unit tests passed.`);
