# 03 - MCP Streamable HTTP 与 Durable Object 中继协议

## 一、MCP Streamable HTTP (`/mcp`) 业务逻辑（`mcp-handler.ts`）

### 1. 路由与方法处理
`/mcp`（以及预留的多设备路由 `/d/:deviceId/mcp`）在通过 OAuth 2.1 `validateToken` 校验后，进入 `handleMcpRequest(request, env, ctx)`：

| HTTP 方法 | 行为与业务逻辑 |
| --- | --- |
| **`POST /mcp`** | 主 RPC 通道。校验 `Content-Type: application/json`，解析单条 JSON-RPC 2.0 对象或批处理数组。校验并透传 `MCP-Protocol-Version` 与 `Mcp-Session-Id`（若无 `Mcp-Session-Id` 且为 `initialize` 请求，则生成新 `crypto.randomUUID()` 作为 `Mcp-Session-Id` 返回；也兼容无状态客户端不带 Session ID 直接调用 `tools/list` / `tools/call`）。 |
| **`GET /mcp`** | Streamable HTTP 可选 SSE 监听流。若客户端携带 `Accept: text/event-stream`，建立长连接 SSE 流（每 15s 发送 `: ping\n\n` 保活），直至客户端断开或收到 `DELETE /mcp`。 |
| **`DELETE /mcp`** | 会话显式终止。清理对应 Session 状态（若有），返回 `204 No Content`。 |

### 2. 边缘直出 vs DO 转发策略
为避免多客户端并发连接反复重置 [DesktopCommanderMCP/src/server.ts](../../DesktopCommanderMCP/src/server.ts) 中的全局单例 `server` 状态，Worker 层采用如下分流逻辑：

- **`initialize`**：向 `DeviceRelayDO` 查询当前缓存的本机 `serverInfo`、`capabilities`、`instructions`（若未缓存则向 Bridge 请求一次，若本机离线则返回默认基础能力或 `-32001`），由 Worker 直接构造标准 `InitializeResult` 返回，并附带 `Mcp-Session-Id` 响应头。
- **`notifications/initialized` / `notifications/cancelled`**：JSON-RPC 通知无 `id`，边缘直接返回 `202 Accepted`（其中 `notifications/cancelled` 可附带转发 `rpc_cancel` 给 Bridge）。
- **`ping`**：边缘直接返回 `{ jsonrpc: "2.0", id, result: {} }`，无需唤醒本机。
- **`tools/list`、`tools/call`、`resources/list`、`resources/read`、`prompts/list` 等**：生成唯一 `reqId`，通过 `env.DEVICE_RELAY.idFromName(deviceId)` 路由至 `DeviceRelayDO` 转发给本机 Bridge。

### 3. SSE Keepalive 实现代码思路
部分 Desktop Commander 工具（如 `start_search`、`start_process` 等待输出、PDF 生成）耗时可能达到数十秒，为防止 Cloudflare 或客户端网关因长时间无字节返回而中断连接：

```typescript
// mcp-handler.ts 核心流式响应逻辑示意
const wantsSse = request.headers.get("accept")?.includes("text/event-stream");

if (!wantsSse) {
  // 纯 JSON 响应（等待 DO 返回，最长 120s）
  const rpcRes = await callRelayDo(stub, rpcPayload, request.signal);
  return jsonResponse(rpcRes, { headers: sessionHeaders });
}

// SSE 流式响应：每 15s 发送保活注释，拿到结果立即推送并关闭流
const { readable, writable } = new TransformStream();
const writer = writable.getWriter();
const encoder = new TextEncoder();

ctx.waitUntil((async () => {
  const timer = setInterval(() => {
    writer.write(encoder.encode(": ping\n\n")).catch(() => {});
  }, 15_000);

  try {
    const rpcRes = await callRelayDo(stub, rpcPayload, request.signal);
    await writer.write(encoder.encode(`event: message\ndata: ${JSON.stringify(rpcRes)}\n\n`));
  } catch (err) {
    const errRes = buildJsonRpcError(rpcPayload.id ?? null, -32603, String(err));
    await writer.write(encoder.encode(`event: message\ndata: ${JSON.stringify(errRes)}\n\n`));
  } finally {
    clearInterval(timer);
    await writer.close().catch(() => {});
  }
})());

return new Response(readable, {
  status: 200,
  headers: {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    ...sessionHeaders,
  },
});
```

---

## 二、`DeviceRelayDO`（SQLite Durable Object）内部状态机（`relay-do.ts`）

### 1. 内存状态 vs SQLite 持久化状态
由于 Durable Object 在 WebSocket 空闲时会进入 Hibernation（休眠），内存变量会被清空，因此必须明确划分状态归属：

- **SQLite 表（跨休眠持久化）**：
  ```sql
  CREATE TABLE IF NOT EXISTS device_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  -- 存储键：
  -- 'hello_info' : 本机 Bridge 上报的 { serverInfo, capabilities, instructions, version }
  -- 'last_seen'  : 最近一次连接/消息时间戳
  ```
- **内存 Map（仅活跃请求周期存在）**：
  - `pendingRequests: Map<string, PendingRpc>`：记录等待 Bridge 返回的 `reqId -> { resolve, reject, timer }`。
  - `waiters: Array<{ resolve, reject, timer }>`：本机短暂重连时，在 **5 秒宽限窗口**内排队的请求等待者。
  - `chunkBuffers: Map<string, ChunkAssembly>`：接收来自 Bridge 的分片缓存，带 **30 秒过期清理**，防止半截传输泄漏内存。

### 2. DO 内部路由 (`fetch`)
Worker 通过内部 URL 调用 DO Stub：
- `GET /internal/connect`：
  1. 校验请求来自合法 Worker（含 `Upgrade: websocket` 且已通过 `DEVICE_TOKEN` 校验）。
  2. 检查 `this.ctx.getWebSockets()` 是否存在旧连接；若存在，向旧连接发送 `close(4001, "Replaced by newer bridge connection")` 实现**单活防抢占**。
  3. 调用 `this.ctx.acceptWebSocket(server, [deviceId])`。
  4. 调用 `this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))`，保证空闲心跳零唤醒计费。
- `POST /internal/rpc`：
  1. 从 `this.ctx.getWebSockets()` 获取当前活跃 WS。
  2. 若无活跃 WS，进入 **5 秒宽限等待**（加入 `waiters` 队列）；若 5s 内仍未收到新 WS 的 `hello` 握手，抛出 `BridgeOfflineError`（`-32001`）。
  3. 派发 `rpc_request`（超 900 KB 自动分片），创建 **120 秒** `setTimeout`；超时后清理 `pendingRequests`，发送 `rpc_cancel` 给 Bridge，并返回 `-32002`。
- `POST /internal/otp`：向在线 Bridge 发送 `otp_challenge`；若无在线 WS，立即返回 `503`。
- `GET /internal/status`：返回 `{ online: this.ctx.getWebSockets().length > 0, lastSeenAt, serverInfo }`（供 `/health` 汇总）。

### 3. Hibernation 唤醒与清理回调
- `webSocketMessage(ws, message)`：解析文本帧；若为 `chunk` 则拼装直到完整；还原完整消息后按 `type` 分发：
  - `hello`：将能力信息写入 SQLite `device_meta`，回复 `hello_ack`，并唤醒所有在 `waiters` 中等待重连的请求。
  - `rpc_response`：查找 `pendingRequests.get(msg.reqId)`，清除 120s 定时器并 `resolve`。
  - `otp_ack`：记录终端确认状态（日志用）。
- `webSocketClose(ws, code, reason)` & `webSocketError(ws, error)`：
  - 如果已无其他活跃 WS，遍历 `pendingRequests` 并立即 reject（报错 `-32003: Bridge disconnected during execution`），避免请求白等满 120 秒。

---

## 三、Worker ↔ Bridge Wire Protocol（`protocol.ts`）

Worker 与 Bridge 共享同一份 TypeScript 协议定义：

```typescript
export const MAX_WS_FRAME_BYTES = 900 * 1024; // 900 KB (安全低于 Cloudflare 1 MiB 限制)
export const BRIDGE_RECONNECT_GRACE_MS = 5_000;
export const RPC_TIMEOUT_MS = 120_000;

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
```

### 大包分片与重组逻辑（`encodeWithChunking` / `ChunkAssembler`）
1. **发送侧**：将 `WireMessage` 序列化为 JSON 字符串 `raw`，用 `TextEncoder` 计算 UTF-8 字节长度。若 `byteLength <= 900 * 1024` 直接发送；否则按字符切片（确保每个分片 UTF-8 字节 ≤ 900 KB）依次发送 `{ type: "chunk", transferId, index, total, data }`。
2. **接收侧**：按 `transferId` 存入 `Map`，记录 `receivedCount`、`chunks: string[]`、`createdAt`；当 `receivedCount === total` 时 `chunks.join("")` 并 `JSON.parse` 还原原始 `WireMessage`；后台每次收到新消息顺带清理超过 30 秒未完成的残留 `transferId`。

---

## 四、HTTP 与 JSON-RPC 错误码映射表

| 错误场景 | HTTP 状态码 | JSON-RPC `error.code` | 说明 |
| --- | --- | --- | --- |
| 未提供或无效的 OAuth Access Token | `401` | — | 附带 `WWW-Authenticate: Bearer resource_metadata="..."` |
| Access Token 缺少所需 Scope | `403` | — | `insufficient_scope` |
| 密码或验证码连续失败 5 次 | `429` | — | 锁定 15 分钟 |
| 无效的 JSON-RPC 请求体 / 解析错误 | `400` | `-32700` / `-32600` | 标准 JSON-RPC Parse error / Invalid Request |
| 本机 Bridge 离线（超过 5s 重连宽限期） | `200` / `503` | **`-32001`** | `Bridge offline: local DesktopCommander is not connected` |
| 单次工具调用超时（超过 120s） | `200` / `504` | **`-32002`** | `Tool execution timed out after 120s` |
| 执行过程中本机 Bridge 意外断开 | `200` | **`-32003`** | `Bridge disconnected during tool execution` |
| 上游 `DesktopCommanderMCP` 子进程异常 | `200` | **`-32004`** | `Local MCP process error` |
| 被 Bridge 本地策略拦截（如 `set_config_value`） | `200` | **`-32005`** | `Tool execution denied by local bridge policy` |
