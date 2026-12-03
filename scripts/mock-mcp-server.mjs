#!/usr/bin/env node
// Minimal JSON-RPC 2.0 stdio MCP server for testing non-DesktopCommander MCPs through dc-cloudflare-bridge.
// Usage: DC_MCP_ENTRY=/abs/path/to/scripts/mock-mcp-server.mjs MOCK_SERVER_NAME=my-custom-mcp node bridge/dist/index.js
import process from "node:process";
import readline from "node:readline";

const SERVER_NAME = process.env.MOCK_SERVER_NAME || "custom-mock-mcp";
const SERVER_VERSION = "1.0.0";

const TOOLS = [
  {
    name: "echo_device",
    description: `Echo input back from ${SERVER_NAME}`,
    inputSchema: {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
    },
  },
  {
    name: "add_numbers",
    description: "Add two numbers",
    inputSchema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (req.id === undefined || req.method?.startsWith("notifications/")) return;

  switch (req.method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: req.params?.protocolVersion || "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      });
      break;
    case "ping":
      send({ jsonrpc: "2.0", id: req.id, result: {} });
      break;
    case "tools/list":
      send({ jsonrpc: "2.0", id: req.id, result: { tools: TOOLS } });
      break;
    case "tools/call": {
      const name = req.params?.name;
      const args = req.params?.arguments || {};
      if (name === "echo_device") {
        send({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: `[${SERVER_NAME}] ${String(args.message ?? "")}` }] },
        });
      } else if (name === "add_numbers") {
        const sum = Number(args.a ?? 0) + Number(args.b ?? 0);
        send({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: String(sum) }] },
        });
      } else {
        send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `Unknown tool: ${name}` } });
      }
      break;
    }
    default:
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } });
  }
});
