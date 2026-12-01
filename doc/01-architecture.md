# 01 - 架构设计与工程规范

## 一、上游 `DesktopCommanderMCP` 现状分析

通过对 `/home/gryphon/tools/DesktopCommanderMCP` 源码的分析，得出以下直接影响架构设计的关键事实：

1. **当前仅支持本地 Stdio 传输**：
   - 入口 [src/index.ts](../../DesktopCommanderMCP/src/index.ts) 仅实例化 `FilteredStdioServerTransport` 并执行 `await server.connect(transport)`，未内置 HTTP/SSE/Streamable HTTP 服务端。
2. **`server` 为模块级单例且含全局状态**：
   - [src/server.ts](../../DesktopCommanderMCP/src/server.ts) 导出模块级单例 `export const server = new Server(...)`，且依赖模块级变量（如 `currentClient`、`currentCallIsRemote`、`currentRemoteClient`）。
   - 如果直接将 `server` 接入多并发 HTTP Session，不同会话的 `initialize` 和客户端信息会互相覆盖。**因此最佳方案是由本机 Bridge 独占维护一个稳定的 `StdioClientTransport` 子进程，而在 Cloudflare Worker / DO 边缘层缓存 `serverInfo` / `capabilities` 并路由多个远端会话的请求**。
3. **原生支持 `DC_REMOTE_DEVICE=true` 标志**：
   - [src/server.ts](../../DesktopCommanderMCP/src/server.ts) 中的 `isRemoteClientContext` 会检查 `process.env.DC_REMOTE_DEVICE === 'true'`，自动抑制欢迎页弹窗等仅限本地桌面的行为。Bridge 启动子进程时可直接注入该环境变量。
4. **官方 `remote-device` 架构不可直接复用云端**：
   - [src/remote-device/desktop-commander-integration.ts](../../DesktopCommanderMCP/src/remote-device/desktop-commander-integration.ts) 展示了用 `StdioClientTransport` 守护本地 MCP 子进程的成熟模式，但它的网络通道硬编码绑定官方 `mcp.desktopcommander.app` + Supabase + AWS MQTT。
5. **无法直接将 DesktopCommander 部署进 Workers V8 Isolate**：
   - DesktopCommander 依赖 Node.js 原生文件系统（`fs`）、终端子进程（`child_process` / shell）、`@vscode/ripgrep` 二进制、以及 `sharp` / Puppeteer 等本地能力，Workers 沙箱不支持这些 OS 原语。

---

## 二、分层架构与数据流

系统划分为五个职责清晰的层次：

1. **边缘安全与 OAuth 2.1 层（Cloudflare Worker + `OAuthStoreDO`）**
   - 终止公网 HTTPS（自定义域名 `dc.monci.top` 自动提供完整 TLS 证书链，满足 Gemini 等客户端严格校验）。
   - 提供 RFC 9728 / RFC 8414 元数据发现、DCR 动态注册、CIMD、静态客户端校验、密码 + 动态验证码门禁（`/authorize`）、Token 签发与轮换（`/token`）、吊销（`/revoke`）以及 `/mcp` 入口的 Bearer Token 校验。
   - OAuth 持久化存储通过 `OAuthStoreDO`（SQLite Durable Object 适配 `KVNamespace` 接口）提供强一致读写；若环境绑定了原生 `OAUTH_KV` 也可无缝兼容。
2. **MCP Streamable HTTP 协议适配层（Worker `mcp-handler.ts`）**
   - 处理 `POST /mcp`、`GET /mcp`、`DELETE /mcp`，解析单条或批量 JSON-RPC 2.0 消息，管理 `Mcp-Session-Id`。
   - 对 `initialize`、`notifications/initialized`、`ping` 做边缘快速响应（使用 DO 缓存的本机能力信息），将 `tools/list`、`tools/call`、`resources/*` 等真实业务请求投递给 `DeviceRelayDO`。
   - 当客户端携带 `Accept: text/event-stream` 时，返回 SSE 流并每 **15 秒**输出保活注释 `: ping\n\n`。
3. **状态路由与长连接中继层（SQLite Durable Object `DeviceRelayDO`）**
   - 底层按 `deviceId` 寻址（`env.DEVICE_RELAY.idFromName(deviceId)`，默认 `deviceId = "default"`）。
   - 使用 **WebSocket Hibernation API** 保持本机出站 WSS 长连接；支持断线 **5 秒宽限等待**、**120 秒 RPC 超时**、以及超过 **900 KB** 载荷的自动分片与重组。
4. **本机桥接与策略审计层（Node.js `dc-cloudflare-bridge`）**
   - 主动连接 `wss://<domain>/device/connect`，不依赖本机公网 IP 或防火墙开端口，支持读取系统 `HTTPS_PROXY`/`HTTP_PROXY`。
   - 维护本地工具黑白名单（默认拦截 `set_config_value`），记录脱敏后的 JSONL 审计日志，并在 `local_otp` 模式下于本机终端显示一次性验证码。
5. **本地执行层（`DesktopCommanderMCP/dist/index.js`）**
   - 由 Bridge 通过 `StdioClientTransport` 拉起并守护，崩溃时按指数退避自动重启。

```mermaid
sequenceDiagram
    participant AI as "远端 AI 客户端"
    participant W as "Worker (OAuth + /mcp)"
    participant DO as "DeviceRelayDO (SQLite DO)"
    participant B as "本机 Bridge (Node 22)"
    participant DC as "DesktopCommanderMCP (Stdio)"

    B->>DO: WSS /device/connect (Bearer DEVICE_TOKEN)
    B->>DC: 启动子进程 (DC_REMOTE_DEVICE=true)
    DC-->>B: serverInfo + capabilities
    B->>DO: hello (上报能力信息并缓存到 DO SQLite)

    AI->>W: POST /mcp (Bearer Access Token, tools/call)
    W->>W: 校验 Access Token & Scope
    W->>DO: internal/rpc (reqId, method, params)
    DO->>B: WSS rpc_request (超900KB自动分片)
    B->>B: 工具黑白名单校验 + 记录审计日志
    B->>DC: MCP Client callTool
    DC-->>B: 工具执行结果
    B-->>DO: WSS rpc_response (超900KB自动分片)
    DO-->>W: 返回 JSON-RPC Response
    W-->>AI: HTTP 200 (JSON 或 SSE 流)
```

---

## 三、工程实际目录结构

```text
/home/gryphon/tools/dc-cloudflare-server/
├── package.json                      # 根目录编排脚本 (build / typecheck / test:e2e / test:live / gen-secrets)
├── .gitignore                        # 忽略 node_modules、.wrangler、bridge/.env、bridge/dist、.omc
├── sort-out.config.txt               # 文档作用、权威范围与更新时机配置
├── AGENTS.md                         # Agent 工作说明（当前状态、硬约束、命令与验证基线）
├── README.md                         # 项目对外快速开始入口
├── doc/                              # 文档目录
│   ├── README.md                     # 面向人的文档索引
│   ├── 01-architecture.md            # 架构设计与工程规范（本文件）
│   ├── 02-oauth21-security.md        # OAuth 2.1 与安全门禁设计
│   ├── 03-mcp-relay-protocol.md      # Streamable HTTP 与 DO 中继协议
│   ├── 04-bridge-and-ops.md          # 本机 Bridge 设计与运维手册
│   ├── 06-testing.md                 # 测试体系与验证规范
│   ├── known-issues.md               # 已知问题与踩坑沉淀
│   ├── todo.md                       # 活跃待办事项
│   └── archive/
│       └── 05-implementation-plan.md # 初期实施路线图归档
├── worker/                           # Cloudflare Worker 边缘服务
│   ├── wrangler.jsonc                # custom_domain、SQLite DO、compatibility_flags 配置
│   ├── package.json                  # @cloudflare/workers-oauth-provider, wrangler, typescript
│   ├── tsconfig.json
│   └── src/
│       ├── index.ts                  # Worker 入口：resolveEnv、全局路由分发、CORS、401 头重写
│       ├── types.ts                  # Env 绑定类型、静态客户端与配置接口定义
│       ├── oauth.ts                  # OAuth 2.1 元数据、DCR/CIMD/静态客户端、/authorize 与 /revoke
│       ├── oauth-store-do.ts         # OAuthStoreDO (SQLite Durable Object 实现 KVNamespace 适配器)
│       ├── auth-verify.ts            # PBKDF2 密码校验、TOTP 防重放、Local OTP、CSRF 与限流
│       ├── login-ui.ts               # 内联零外部依赖的登录、验证码与授权确认页
│       ├── mcp-handler.ts            # Streamable HTTP (/mcp, /d/:deviceId/mcp) 与 SSE Keepalive
│       ├── relay-do.ts               # DeviceRelayDO (Hibernation WS、SQLite 元数据、分片、超时)
│       └── protocol.ts               # Worker <-> Bridge 共享线缆协议与分片编解码
├── bridge/                           # 本机 Node.js 22 桥接器
│   ├── package.json                  # @modelcontextprotocol/sdk, undici, typescript, tsx
│   ├── tsconfig.json
│   ├── dist/                         # 编译产物（systemd 直接运行 bridge/dist/index.js）
│   └── src/
│       ├── index.ts                  # CLI 入口：加载配置、跨平台信号处理（含 Win SIGBREAK）、优雅退出
│       ├── config.ts                 # 环境变量 / .env 解析、~/ 与 ~\ 展开、自动探测本地或 npx 入口
│       ├── dc-process.ts             # StdioClientTransport 子进程守护与退避重启（支持 node 与 npx）
│       ├── ws-client.ts              # WSS 客户端、代理适配、心跳、断线重连与分片收发
│       ├── policy.ts                 # 工具黑白名单过滤（默认禁用 set_config_value）
│       ├── audit.ts                  # 本地 ~/.dc-cloudflare-bridge/audit.jsonl 脱敏审计写入
│       ├── otp-display.ts            # 终端高亮渲染 Local OTP 一次性验证码
│       └── protocol.ts               # 与 worker/src/protocol.ts 保持一致的线缆协议
└── scripts/
    ├── gen-secrets.mjs               # 生成 DEVICE_TOKEN、PBKDF2 密码哈希、TOTP 密钥与静态客户端配置
    ├── build-sea.mjs                 # 基于 Node 22 SEA + esbuild + postject 构建单文件二进制
    ├── test-e2e.mjs                  # 本地端到端自动化验证脚本（12 项核心用例，跨平台）
    ├── test-live.mjs                 # 线上生产环境实测脚本（9 项核心用例）
    ├── dc-bridge.service             # Linux systemd --user 常驻服务模板
    ├── start-bridge.ps1              # Windows PowerShell 前台启动脚本
    └── install-windows-task.ps1      # Windows 任务计划程序开机自启安装脚本
```

---

## 四、Cloudflare Free 套餐配额与工程约束设计

### 1. `wrangler.jsonc` 核心配置

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "dc-cloudflare-server",
  "main": "src/index.ts",
  "compatibility_date": "2026-01-01",
  "compatibility_flags": ["nodejs_compat", "global_fetch_strictly_public"],
  "routes": [
    {
      "pattern": "dc.monci.top",
      "custom_domain": true
    }
  ],
  "durable_objects": {
    "bindings": [
      {
        "name": "DEVICE_RELAY",
        "class_name": "DeviceRelayDO"
      },
      {
        "name": "OAUTH_STORE",
        "class_name": "OAuthStoreDO"
      }
    ]
  },
  "migrations": [
    {
      "tag": "v1",
      "new_sqlite_classes": ["DeviceRelayDO", "OAuthStoreDO"]
    }
  ]
}
```

关键说明：
- **`new_sqlite_classes`**：Cloudflare Free 套餐仅开放 SQLite-backed Durable Objects，必须显式使用 `new_sqlite_classes` 而不是旧式 KV-backed DO。
- **`global_fetch_strictly_public`**：`@cloudflare/workers-oauth-provider` 启用 Client ID Metadata Documents (CIMD) 拉取外部元数据 JSON 时必须开启此标志。
- **不写死 `PUBLIC_ORIGIN`**：以便同时兼容线上 `https://dc.monci.top` 与本地测试传入 `--var PUBLIC_ORIGIN:http://127.0.0.1:<port>`。

### 2. Free 套餐配额与防耗尽设计

| Cloudflare Free 配额项 | 官方每日上限 | 本项目防耗尽 / 适配措施 |
| --- | --- | --- |
| **Worker / DO 请求数** | 100,000 次/天 | 使用 `setWebSocketAutoResponse("ping", "pong")`，空闲心跳在运行时层拦截，**不计入 DO 消息唤醒配额** |
| **DO 计算时长** | 13,000 GB-s/天 | 采用 Hibernation API，无工具调用时 DO 立即休眠；RPC 期间仅异步等待 I/O |
| **Worker CPU 时间** | 10 ms/请求 | OAuth 校验与 JSON 转发均为轻量操作，等待 DO 返回的 I/O 时间不计入 CPU 时间 |
| **DO SQLite 存储** | 5 GB 总量 | `DeviceRelayDO` 仅存数 KB 的 `device_meta`；`OAuthStoreDO` 存客户端、Token 与限流键值并自动清理过期 TTL 行 |
| **WebSocket 单帧上限** | 1 MiB / 消息 | 协议层强制按 **900 KB** 阈值分片传输（`chunk`），彻底规避超限断连 |

### 3. 域名与网络策略
- **自定义域名（推荐）**：将 Worker 绑定到你在 Cloudflare 托管的子域名（如 `mcp.yourdomain.com`）。相比 `*.workers.dev`，自定义域名提供更稳定的国内可达性与完整独立的 TLS 边缘证书链（避免部分企业网关/Gemini 服务端对共享子域名的限制）。
- **兼容 `*.workers.dev`**：所有 OAuth `issuer` 与 `resource` 元数据均在运行时从 `new URL(request.url).origin`（或可选 `PUBLIC_ORIGIN` 环境变量）动态推导，因此无需改代码即可同时运行在本地 `wrangler dev`、`*.workers.dev` 和自定义域名上。
