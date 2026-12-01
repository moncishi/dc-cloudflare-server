# dc-cloudflare-server

将本地 [DesktopCommanderMCP](../DesktopCommanderMCP)（或通过 `npx` 按需拉起的 `@wonderwhy-er/desktop-commander`）以 **Cloudflare Workers + SQLite Durable Objects + OAuth 2.1** 暴露为公网 MCP Streamable HTTP 服务。

- **零侵入上游**：无需修改 `DesktopCommanderMCP` 源码，也无需本机公网 IP 或 `cloudflared`。
- **完整 OAuth 2.1 门禁**：支持 RFC 9728 / RFC 8414 自动发现、DCR 动态注册、CIMD、静态客户端预置（Gemini）、PKCE `S256`、Refresh Token 轮换、PBKDF2 密码 + TOTP / 本机终端 OTP。
- **跨平台兼容**：支持 **Windows 10/11（PowerShell / 任务计划程序）**、**Linux（systemd）** 与 **macOS**；Cloudflare 侧兼容 **Workers Free 套餐**（基于 `DeviceRelayDO` + `OAuthStoreDO` SQLite DO，无需额外开通 KV 权限）。

---

## 环境要求

- **Node.js `>= 22.12.0`**（内置原生 WebSocket 与 `process.loadEnvFile`）
- **Cloudflare 账号**（Free 套餐即可；可绑定自定义域名或使用 `*.workers.dev`）

---

## 5 步快速上手

### 第 1 步：克隆仓库并安装构建

```bash
git clone https://github.com/moncishi/dc-cloudflare-server.git
cd dc-cloudflare-server
npm run install:all
npm run build
```

### 第 2 步：生成部署密钥与配置

```bash
npm run gen-secrets
```

脚本会交互式生成并打印：
1. `DEVICE_TOKEN`（Worker 与本机 Bridge 鉴权密钥）
2. `ADMIN_PASSWORD_HASH`（授权页管理密码的 PBKDF2-SHA256 哈希）
3. `TOTP_SECRET` 与 `otpauth://` URI（请录入手机 Authenticator / 1Password）
4. 可选的 `STATIC_CLIENTS_JSON`（用于 Gemini 等不支持 DCR 的静态客户端）
5. 可直接保存的 `bridge/.env` 模板

> 如果要绑定你自己的域名，请修改 [worker/wrangler.jsonc](./worker/wrangler.jsonc) 中的 `routes`（或删除 `routes` 直接使用默认 `*.workers.dev`）。

### 第 3 步：部署 Cloudflare Worker 与写入 Secrets

```bash
cd worker
npx wrangler login
npx wrangler deploy
npx wrangler secret put DEVICE_TOKEN
npx wrangler secret put ADMIN_PASSWORD_HASH
npx wrangler secret put TOTP_SECRET
# 可选（若第 2 步生成了静态客户端）：
npx wrangler secret put STATIC_CLIENTS_JSON
cd ..
```

部署完成后验证健康端点（替换为你的域名）：
```bash
curl https://dc.monci.top/health
# 预期返回: {"ok":true,"deviceId":"default","bridgeOnline":false,...}
```

### 第 4 步：创建 `bridge/.env`

将第 2 步输出的模板保存为 `bridge/.env`，并按实际情况填写 `WORKER_WS_URL` 与 `DC_MCP_ENTRY`：

```dotenv
WORKER_WS_URL=wss://dc.monci.top/device/connect
DEVICE_TOKEN=<第 2 步生成的 DEVICE_TOKEN>
DEVICE_ID=default
# 二选一：指向本地构建好的 DesktopCommanderMCP/dist/index.js，或直接用 npx 免克隆拉起：
DC_MCP_ENTRY=npx:@wonderwhy-er/desktop-commander
DC_DISABLED_TOOLS=set_config_value
DC_ALLOWED_TOOLS=
AUDIT_LOG_PATH=~/.dc-cloudflare-bridge/audit.jsonl
```

### 第 5 步：启动本机 Bridge

#### 方式 A：直接下载预编译单文件二进制（推荐）

前往仓库 **GitHub Releases** 下载对应平台的单文件可执行程序（`dc-bridge-win-x64.exe` / `dc-bridge-linux-x64` / `dc-bridge-macos-arm64`），将第 4 步的 `.env` 放在二进制同级目录下即可直接运行（默认通过 `npx:@wonderwhy-er/desktop-commander` 拉起官方 Desktop Commander 时，本机需在 `PATH` 中具备 `node`/`npx`）：

```powershell
# Windows
.\dc-bridge-win-x64.exe
```
```bash
# Linux / macOS
chmod +x ./dc-bridge-linux-x64 && ./dc-bridge-linux-x64
```
也可以在本地自行构建单文件可执行程序：`npm run build:binary`（产物位于 `dist-sea/`）。

#### 方式 B：从源码脚本运行

#### Windows（PowerShell）

前台运行（适合首次调试）：
```powershell
.\scripts\start-bridge.ps1
```

注册为开机自启后台任务（Windows 任务计划程序）：
```powershell
.\scripts\install-windows-task.ps1
# 如需卸载：.\scripts\install-windows-task.ps1 -Uninstall
```

#### Linux（`systemd --user`）

```bash
chmod 600 bridge/.env
mkdir -p ~/.config/systemd/user
cp scripts/dc-bridge.service ~/.config/systemd/user/dc-bridge.service
# 如 Node 路径不同，请按需调整 service 中的 ExecStart
systemctl --user daemon-reload
systemctl --user enable --now dc-bridge.service
systemctl --user status dc-bridge.service --no-pager
```

Bridge 启动成功后，再次访问 `/health` 应看到 `"bridgeOnline": true`。

---

## 客户端接入指南

| 客户端 | 接入方式 |
| --- | --- |
| **MCP Inspector** | Transport 选 `Streamable HTTP`，URL 填 `https://<你的域名>/mcp`，自动走 DCR + OAuth 2.1 PKCE |
| **Claude Web / ChatGPT 开发者模式** | 添加 Custom Connector，URL 填 `https://<你的域名>/mcp`，在弹窗中输入管理密码 + TOTP 验证码 |
| **Gemini Enterprise / Connected Apps** | URL 填 `https://<你的域名>/mcp`，若要求固定 OAuth 凭据，填写 `STATIC_CLIENTS_JSON` 对应的 `client_id` / `client_secret`（Redirect URI: `https://vertexaisearch.cloud.google.com/oauth-redirect`） |
| **Open WebUI / LibreChat** | 添加 Streamable HTTP MCP Server，配置相同公网 URL 与 OAuth 2.1 |

---

## 验证与测试

```bash
# 静态类型检查（worker + bridge）
npm run typecheck

# 本地全量端到端测试（12 项用例，无需公网）
npm run test:e2e

# 线上真实生产环境测试（9 项用例，需先设置 LIVE_ADMIN_PASSWORD 等或存在 credentials.json）
npm run test:live
```

---

## 文档导航

- 完整文档索引：[doc/README.md](./doc/README.md)
- 系统架构与资源拓扑：[doc/01-architecture.md](./doc/01-architecture.md)
- OAuth 2.1 与安全门禁：[doc/02-oauth21-security.md](./doc/02-oauth21-security.md)
- Streamable HTTP 与中继协议：[doc/03-mcp-relay-protocol.md](./doc/03-mcp-relay-protocol.md)
- Bridge 运维与策略审计：[doc/04-bridge-and-ops.md](./doc/04-bridge-and-ops.md)
- 测试体系与验证规范：[doc/06-testing.md](./doc/06-testing.md)
- 已知问题与踩坑沉淀：[doc/known-issues.md](./doc/known-issues.md)
- Agent 工作说明：[AGENTS.md](./AGENTS.md)
