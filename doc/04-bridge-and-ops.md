# 04 - 本机 Bridge 设计与运维部署手册

## 一、本机 Bridge 模块实现思路（`/home/gryphon/tools/dc-cloudflare-server/bridge/`）

### 1. 子进程守护：`dc-process.ts`
参考上游 [src/remote-device/desktop-commander-integration.ts](../../DesktopCommanderMCP/src/remote-device/desktop-commander-integration.ts) 的成熟模式，基于 `@modelcontextprotocol/sdk/client/index.js` 与 `StdioClientTransport` 封装 `LocalDcProcess` 类：

- **启动参数与环境**：
  - 默认自动探测同级目录 `../DesktopCommanderMCP/dist/index.js`；若不存在（例如独立部署在 Windows），自动回退为 `npx:@wonderwhy-er/desktop-commander`（也可通过 `DC_MCP_ENTRY` 显式覆盖）。
  - 注入环境变量 `{ ...process.env, DC_REMOTE_DEVICE: "true" }`，抑制本地浏览器欢迎页弹窗。
- **就绪自检**：`connect()` 完成后立即调用一次 `client.listTools()` 验证子进程真正可响应，同时记录 `serverInfo` 与 `capabilities` 供上报 `hello`。
- **崩溃自愈**：监听 `client.onclose` 与 `client.onerror`；发生意外退出时标记 `ready = false`，按指数退避（`250ms -> 500ms -> 1s -> ... -> 上限 5s` + 随机抖动）自动拉起新子进程。
- **并发与串行**：对 `callTool` / `listTools` 提供统一的 `ensureReady()` 入口（并发调用复用同一个 `reinitPromise`，避免同时拉起多个重复子进程）。

### 2. WebSocket 客户端与代理适配：`ws-client.ts`
- **连接地址与鉴权**：连接 `wss://<your-domain>/device/connect?deviceId=<deviceId>`，Header 携带 `Authorization: Bearer <DEVICE_TOKEN>`。
- **代理支持（国内网络环境关键）**：
  - 使用 Node 22 原生 `WebSocket`（底层基于 `undici`）；若环境变量存在 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`，通过 `undici` 的 `EnvHttpProxyAgent` / `ProxyAgent` 作为 `dispatcher` 传入 WebSocket 构造器，确保处于代理环境下也能稳定连上 Cloudflare 边缘节点。
- **心跳与重连**：
  - 连接建立后立即发送 `hello`（带上本地 `DesktopCommanderMCP` 的 `serverInfo` 与 `capabilities`）。
  - 每 **25 秒**发送一次字符串 `"ping"`，若 **10 秒**内未收到 `"pong"` 则主动断开触发重连。
  - 重连采用指数退避（`1s -> 2s -> 4s -> ... -> 上限 30s` + 随机抖动）。
  - 若收到服务端关闭码 **`4001`**（被另一台同 `deviceId` 实例抢占），打印醒目告警并拉长退避（如 30s）或提示排查重复进程。
- **分片收发**：复用 `protocol.ts` 中的 `encodeWithChunking` 与 `ChunkAssembler`，对称处理超过 900 KB 的请求/响应。

### 3. 本地权限策略：`policy.ts`
- 默认配置：
  - `DC_DISABLED_TOOLS="set_config_value"`（逗号分隔，默认禁止远端篡改本地安全边界）。
  - `DC_ALLOWED_TOOLS=""`（空字符串表示允许除禁用清单外的所有工具；若设置则仅允许白名单内的工具）。
- 执行逻辑：
  1. `tools/list` 返回前过滤掉不符合策略的工具定义，让 AI 模型根本看不到被禁用的工具。
  2. `tools/call` 执行前再次调用 `isToolAllowed(toolName)`，拦截则直接返回 JSON-RPC 错误 `-32005` 并写入审计日志 `status: "denied"`。

### 4. 本地脱敏审计：`audit.ts`
- 日志路径：`~/.dc-cloudflare-bridge/audit.jsonl`（[bridge/src/config.ts](../bridge/src/config.ts) 自动展开 `~/`；目录不存在时自动 `mkdir -p` 并设置 `0700` 权限）。
- 记录字段：`ts`、`reqId`、`clientId`、`tool`、`argsSummary`、`status`（`ok` / `error` / `denied`）、`durationMs`、`resultBytes`、`errorMessage`。
- 脱敏规则：
  - 参数键名匹配 `/(token|password|secret|key|auth)/i` 时值替换为 `"[REDACTED]"`。
  - 字符串参数超过 200 字符时截断并标注总长度（避免把整份代码文件重复写入审计日志）。

### 5. 本地终端验证码展示：`otp-display.ts`
当 Worker 在 `local_otp` 或 `both` 模式下发 `otp_challenge` 时，Bridge 终端输出醒目方框：
```text
╔════════════════════════════════════════════════════════════╗
║  🔐 远端 OAuth 授权请求 - 本机一次性验证码                 ║
╠════════════════════════════════════════════════════════════╣
║  客户端: Gemini Enterprise (gemini-connected-app)          ║
║  来源IP: 203.0.113.10                                      ║
║  验证码: 482910   (有效期 180 秒，单次有效)                ║
╚════════════════════════════════════════════════════════════╝
```
同时回传 `{ type: "otp_ack", challengeId, displayedAt }` 给 DO。

---

## 二、密钥生成脚本规划：`scripts/gen-secrets.mjs`

一键交互式生成部署所需全部安全凭据，无需手动拼接哈希或安装重型第三方工具：
1. 生成 32 字节随机十六进制 `DEVICE_TOKEN`（256-bit）。
2. 交互式输入管理密码（隐藏回显），生成随机 16 字节 Salt 与 100,000 次迭代的 `ADMIN_PASSWORD_HASH`（`pbkdf2$100000$<salt>$<hash>`）。
3. 生成 20 字节随机 Base32 `TOTP_SECRET`，构造标准 `otpauth://totp/DesktopCommander:admin?secret=...&issuer=DC-Cloudflare` URI，供手机 Authenticator 手动录入或导入。
4. （可选）输入静态客户端 ID（如 `gemini-web`），自动生成强随机 `client_secret` 并输出含 `client_secret_sha256` 的 `STATIC_CLIENTS_JSON` 格式字符串及明文提示（仅展示一次）。
5. 输出可直接复制执行的 `wrangler secret put ...` 命令与 `bridge/.env` 模板。

---

## 三、全量环境变量与 Secrets 清单

### 1. Worker 侧（`wrangler secret put` 或 `wrangler.jsonc` `vars`）

| 变量名 | 类型 | 必填 | 默认值 / 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `DEVICE_TOKEN` | Secret | 是 | 64位随机hex | 本机 Bridge 连接 `/device/connect` 的密钥 |
| `ADMIN_PASSWORD_HASH` | Secret | 是 | `pbkdf2$100000$...` | `/authorize` 管理密码哈希 |
| `AUTH_OTP_MODE` | Var/Secret | 否 | `totp` | `totp` / `local_otp` / `both` / `none` |
| `TOTP_SECRET` | Secret | 条件 | Base32 字符串 | 当模式为 `totp` 或 `both` 时必填 |
| `STATIC_CLIENTS_JSON` | Secret | 否 | `[]` | 预注册静态客户端 JSON 数组（含 Gemini 回调） |
| `PUBLIC_ORIGIN` | Var | 否 | 自动推导 | 可选强制覆盖 OAuth `issuer` 根域名 |

### 2. Bridge 侧（`bridge/.env` 或系统环境变量）

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `WORKER_WS_URL` | 是 | — | 如 `wss://mcp.yourdomain.com/device/connect` |
| `DEVICE_TOKEN` | 是 | — | 与 Worker Secret `DEVICE_TOKEN` 保持一致 |
| `DEVICE_ID` | 否 | `default` | 设备标识（多设备预留） |
| `DC_MCP_ENTRY` | 否 | 自动探测或 `npx:@wonderwhy-er/desktop-commander` | 本地 `dist/index.js` 路径或 `npx:<package>` |
| `DC_DISABLED_TOOLS` | 否 | `set_config_value` | 禁止远端调用的工具列表（逗号分隔） |
| `DC_ALLOWED_TOOLS` | 否 | `""` | 工具白名单（留空表示除禁用项外全放行） |
| `AUDIT_LOG_PATH` | 否 | `~/.dc-cloudflare-bridge/audit.jsonl` | 本地审计日志路径 |
| `HTTPS_PROXY` | 否 | 读取系统环境 | 若本机需代理访问 Cloudflare，自动生效 |

---

## 四、部署与客户端接入指南

### 1. Cloudflare 上线步骤
1. 认证 Wrangler：运行 `npx wrangler login` 或通过环境变量传入 `CLOUDFLARE_API_TOKEN`。
2. 部署 Worker（`OAuthStoreDO` 与 `DeviceRelayDO` 会随 `worker/wrangler.jsonc` 中的 `migrations` 自动创建，且 `routes` 已声明 `dc.monci.top` 自定义域名，无需单独建 KV）：
   ```bash
   cd worker && npx wrangler deploy
   ```
3. 运行 `node scripts/gen-secrets.mjs` 生成凭据并依次写入 Worker Secrets：
   - `npx wrangler secret put DEVICE_TOKEN`
   - `npx wrangler secret put ADMIN_PASSWORD_HASH`
   - `npx wrangler secret put TOTP_SECRET`
   - `npx wrangler secret put STATIC_CLIENTS_JSON`（如需配置 Gemini 静态客户端）
4. 验证公网健康状态：`curl -sS https://dc.monci.top/health`。

### 2. 本机 `systemd --user` 常驻配置模板（`scripts/dc-bridge.service`）
```ini
[Unit]
Description=Desktop Commander Cloudflare Bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/gryphon/tools/dc-cloudflare-server/bridge
EnvironmentFile=/home/gryphon/tools/dc-cloudflare-server/bridge/.env
ExecStart=/home/gryphon/.nvm/versions/node/v22.23.1/bin/node /home/gryphon/tools/dc-cloudflare-server/bridge/dist/index.js
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```
常用运维命令：
- 先确保已编译 Bridge：`npm run build`
- 启用开机自启并启动：`systemctl --user enable --now dc-bridge.service`
- 查看实时日志（含 `local_otp` 验证码）：`journalctl --user -u dc-bridge.service -f`

### 3. Windows PowerShell 与任务计划程序常驻
- 前台启动（推荐先跑通验证）：
  ```powershell
  .\scripts\start-bridge.ps1
  ```
- 注册为当前用户开机自启后台任务（`DC-Cloudflare-Bridge`）：
  ```powershell
  .\scripts\install-windows-task.ps1
  # 卸载：.\scripts\install-windows-task.ps1 -Uninstall
  ```
- **单文件二进制分发**：可通过 `npm run build:binary` 本地构建当前平台的 Node 22 SEA 可执行文件（`dist-sea/`），或由 `.github/workflows/release.yml` 在打 `v*` tag 时自动构建并发布 Windows/Linux/macOS 三端可执行文件至 GitHub Releases。

### 4. 主流客户端接入对照表

| 客户端 | 接入配置要点 |
| --- | --- |
| **MCP Inspector** (测试推荐) | Transport 选 `Streamable HTTP`，URL 填 `https://<domain>/mcp`，自动走 DCR + OAuth 2.1 PKCE |
| **Gemini Enterprise / Connected Apps** | Transport 选 `Streamable HTTP`，URL 填 `https://<domain>/mcp`；若平台要求手动填 OAuth 参数，使用 `STATIC_CLIENTS_JSON` 中的 `client_id` / `client_secret`，Redirect URI 为 `https://vertexaisearch.cloud.google.com/oauth-redirect` |
| **Claude Web / ChatGPT 开发者模式** | 添加 Custom Connector，URL 填 `https://<domain>/mcp`，自动完成 RFC 9728 / 8414 发现与 DCR 注册，弹窗中输入管理密码 + 验证码即可完成绑定 |
| **Open WebUI / LibreChat** | 添加 Streamable HTTP MCP Server，配置相同公网 URL 与 OAuth 2.1 |
