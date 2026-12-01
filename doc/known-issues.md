# 已知问题与踩坑沉淀（Known Issues）

> 本文件仅记录**长期有效、可复现的工程约束与排坑解法**（格式：现象 / 原因 / 解法 / 适用条件）；不记录时间线流水。

---

### KI-01：Cloudflare API Token 缺少 KV 权限导致无法创建 `OAUTH_KV`
- **现象**：调用 Cloudflare KV API 或 `wrangler kv namespace create` 返回 `code 10000: Authentication error`。
- **原因**：用户提供的 API Token 未授予 `Account -> Workers KV Storage -> Edit` 权限（仅包含 Workers Scripts、Custom Domains、DNS、D1）。
- **解法**：在 [worker/src/oauth-store-do.ts](../worker/src/oauth-store-do.ts) 实现基于 SQLite Durable Object 的 `OAuthStoreDO` 与 `createDurableObjectKvAdapter()`，并在 [worker/src/index.ts](../worker/src/index.ts) 的 `resolveEnv()` 中自动适配为 `env.OAUTH_KV`。
- **适用条件**：当前生产环境（`worker/wrangler.jsonc` 未配置 `kv_namespaces` 时自动生效；若未来绑定了真实 `OAUTH_KV` 则优先使用原生 KV）。

### KI-02：`@cloudflare/workers-oauth-provider@0.0.6` 与完整 MCP OAuth 2.1 规范的差异
- **现象**：直接仅靠库默认行为时，静态客户端 `client_secret` 校验失败、缺少 RFC 9728 发现端点及 `/revoke`、401 响应不含 `resource_metadata`。
- **原因**：`@cloudflare/workers-oauth-provider@0.0.6` 内部使用 **SHA-256 hex**（而非 PBKDF2）校验 `clientSecret`，且未内置 `/.well-known/oauth-protected-resource`、独立 `POST /revoke`、CIMD 预拉取及 DCR 回调白名单校验。
- **解法**：
  1. `STATIC_CLIENTS_JSON` 与 `scripts/gen-secrets.mjs` 统一输出 `client_secret_sha256` 字段。
  2. 在 [worker/src/oauth.ts](../worker/src/oauth.ts) 与 [worker/src/index.ts](../worker/src/index.ts) 外层补齐上述端点与 401 `WWW-Authenticate` 重写。
- **适用条件**：使用 `@cloudflare/workers-oauth-provider@0.0.6` 时始终适用；若升级到该库更高版本，需重新核对内部 KV Schema 与端点行为。

### KI-03：`wrangler dev --local` 在配置 `custom_domain: true` 时改写 `request.url` 域名
- **现象**：本地启动 `wrangler dev --local` 后，未传 `PUBLIC_ORIGIN` 时 `/.well-known/*` 返回 `https://dc.monci.top/...` 而非 `http://127.0.0.1:<port>/...`。
- **原因**：`worker/wrangler.jsonc` 顶层声明了 `"routes": [{ "pattern": "dc.monci.top", "custom_domain": true }]`，Wrangler 本地开发服务器会按路由域名构造 `request.url`。
- **解法**：`worker/wrangler.jsonc` 不写死 `PUBLIC_ORIGIN`；本地测试脚本 [scripts/test-e2e.mjs](../scripts/test-e2e.mjs) 启动 `wrangler dev` 时显式传入 `--var PUBLIC_ORIGIN:http://127.0.0.1:<port>`。
- **适用条件**：任何针对本地 `wrangler dev` 的测试或调试。

### KI-04：30 秒内连续重跑 `npm run test:live` 触发 `L05` 返回 `401`
- **现象**：刚跑完一次 `npm run test:live` 后立即（30 秒内）再次运行，可能在 `L05` 授权步收到 `401`。
- **原因**：服务端开启了 RFC 6238 TOTP 90 秒防重放保护（`totp:used:<timeStep>`），同一时间步的 6 位验证码仅允许使用一次。
- **解法**：两次运行 `npm run test:live` 之间间隔超过 **30 秒**（跨过当前 TOTP 步长窗口）。
- **适用条件**：`AUTH_OTP_MODE` 为 `totp` 或 `both` 时属预期安全行为。

### KI-05：`POST /mcp` 在携带 `text/event-stream` Accept 头时返回 SSE 帧
- **现象**：测试脚本或自定义 HTTP 客户端请求 `POST /mcp` 时若带有 `Accept: application/json, text/event-stream`，直接调用 `JSON.parse(body)` 会抛语法错误。
- **原因**：[worker/src/mcp-handler.ts](../worker/src/mcp-handler.ts) 按 MCP Streamable HTTP 规范，在客户端接受 `text/event-stream` 时返回 `event: message\ndata: {...}\n\n`（并每 15s 输出 `: ping\n\n` 保活）。
- **解法**：客户端需解析 SSE `data:` 行，或在不需要长耗时保活时仅发送 `Accept: application/json`。
- **适用条件**：所有调用 `/mcp` 的脚本与 SDK 客户端。

### KI-06：`systemd --user` 找不到 nvm 安装的 `node`
- **现象**：在 `dc-bridge.service` 中使用 `ExecStart=/usr/bin/env node ...` 时，服务启动报找不到 `node`。
- **原因**：`systemd --user` 默认 `PATH` 不包含用户 shell 的 `~/.nvm` 初始化路径。
- **解法**：[scripts/dc-bridge.service](../scripts/dc-bridge.service) 中 `ExecStart` 使用 Node 22 绝对路径 `/home/gryphon/.nvm/versions/node/v22.23.1/bin/node` 并直接运行编译产物 `bridge/dist/index.js`。
- **适用条件**：本机通过 nvm 管理 Node 版本且以 `systemd --user` 托管 Bridge 时。

### KI-07：Node.js `fs` 不自动展开路径中的 `~/`
- **现象**：当 `AUDIT_LOG_PATH=~/.dc-cloudflare-bridge/audit.jsonl` 未经处理直接传给 `fs.mkdir` / `fs.appendFile` 时，会在当前工作目录下创建字面量 `./~/` 目录。
- **原因**：Node.js 文件系统 API 不执行 shell 波浪号展开。
- **解法**：[bridge/src/config.ts](../bridge/src/config.ts) 中通过 `expandHome()` 将 `~/` 显式替换为 `os.homedir()`。
- **适用条件**：`AUDIT_LOG_PATH` 等配置文件中的家目录路径。

### KI-08：上游 `DesktopCommanderMCP` 单例状态与家目录写权限
- **现象**：多并发远程会话直接连上游 MCP `Server` 实例会互相覆盖 `currentClient` 等全局状态；受限环境直接运行会尝试写入 `~/.claude-server-commander/` 失败。
- **原因**：上游 `src/server.ts` 导出模块级单例且默认将配置/统计写入用户家目录。
- **解法**：由本机 Bridge 独占维护单一 `StdioClientTransport` 子进程并注入 `DC_REMOTE_DEVICE=true`；本地自动化测试将 `HOME` 隔离到 `/tmp`。
- **适用条件**：所有本地与云端集成场景。

### KI-09：`systemd --user` 在用户完全登出后的保活依赖 `linger`
- **现象**：当前桌面或 SSH 会话全部登出时，用户级 systemd 实例可能随会话结束而停止 `dc-bridge.service`。
- **原因**：Linux 默认仅在用户有活跃登录会话时运行 `user@<uid>.service`，除非开启 `linger`。
- **解法**：如需无人值守后台常驻，由管理员执行 `loginctl enable-linger gryphon`（详见 [todo.md](./todo.md)）。
- **适用条件**：需要退出所有登录会话后仍保持公网 MCP 在线的场景。
