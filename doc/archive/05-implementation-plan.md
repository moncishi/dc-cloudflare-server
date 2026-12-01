> **[已归档文档]** 本文件为项目初期实施路线图历史快照，仅作溯源参考。当前测试体系与验收用例请见 [../06-testing.md](../06-testing.md)，活跃待办事项请见 [../todo.md](../todo.md)。

# 05 - 分阶段实施计划与端到端验收矩阵

## 一、分阶段实施路线图（Phase 1 ~ Phase 5）

### Phase 1：上游产物准备与新工程脚手架
| Task | 目标文件 / 目录 | 前置依赖 | 核心实现要点 | 验收标准 |
| --- | --- | --- | --- | --- |
| P1.1 | `/home/gryphon/tools/DesktopCommanderMCP/` | Node v22.23.1 | 执行 `npm install && npm run build` 生成 `dist/index.js`（**不修改任何上游源码**） | `dist/index.js` 存在且 `git status` 无源码改动 |
| P1.2 | `dc-cloudflare-server/package.json`, `worker/`, `bridge/` | P1.1 | 初始化工作区根目录与 `worker/`、`bridge/` 的 `package.json`、`tsconfig.json`、`wrangler.jsonc` | `npm install` 成功，TypeScript 编译配置无报错 |

### Phase 2：Worker 核心与 OAuth 2.1 安全层
| Task | 目标文件 | 前置依赖 | 核心实现要点 | 验收标准 |
| --- | --- | --- | --- | --- |
| P2.1 | `worker/src/protocol.ts`, `worker/src/types.ts` | P1.2 | 定义 `WireMessage`、分片编解码 `encodeWithChunking` / `ChunkAssembler`、`Env` 接口与静态客户端类型 | `tsc --noEmit` 通过，分片单测（>900KB 拆分还原）通过 |
| P2.2 | `worker/src/auth-verify.ts` | P2.1 | 实现 PBKDF2 密码校验（常量时间）、RFC 6238 TOTP + KV 防重放、Local OTP 生成与核验、CSRF 绑定与 5 次失败锁定 15 分钟 | 单元测试覆盖正确/错误密码、TOTP 窗口与重放拦截、限流锁定 |
| P2.3 | `worker/src/login-ui.ts` | P2.2 | 内联零 CDN 授权页面，严格 HTML 转义与 CSP 头，动态渲染 TOTP 或“发送本机验证码”按钮 | HTML 无 XSS 注入风险，4 种 `AUTH_OTP_MODE` 均正常渲染 |
| P2.4 | `worker/src/oauth.ts` | P2.2, P2.3 | 集成 `@cloudflare/workers-oauth-provider`，配置 RFC 9728/8414、DCR 限流、CIMD 与 `STATIC_CLIENTS_JSON`、PKCE `S256` 与 Refresh Token 轮换 | `/.well-known/*` 返回规范字段，DCR 拒绝非法 `redirect_uri` |
| P2.5 | `worker/src/relay-do.ts` | P2.1 | 实现 `DeviceRelayDO`（SQLite `device_meta` 表、Hibernation WS、单活 `4001` 抢占、5s 重连宽限、120s 超时、分片重组、`/internal/otp`） | `wrangler dev` 下可正常建立 WS 连接并处理超时/离线错误 |
| P2.6 | `worker/src/mcp-handler.ts`, `worker/src/index.ts` | P2.4, P2.5 | 实现 `/mcp` Streamable HTTP（`POST`/`GET`/`DELETE`、15s SSE Keepalive、边缘 `initialize`/`ping` 响应）与顶层路由分发 | `wrangler dev` 本地启动零报错，`/health` 返回正常 |

### Phase 3：本机 Bridge 与密钥工具
| Task | 目标文件 | 前置依赖 | 核心实现要点 | 验收标准 |
| --- | --- | --- | --- | --- |
| P3.1 | `bridge/src/dc-process.ts` | P1.1, P1.2 | 通过 `StdioClientTransport` 启动 `DesktopCommanderMCP/dist/index.js`（`DC_REMOTE_DEVICE=true`），自检 `listTools`，崩溃指数退避重启 | 可独立拉起上游进程并成功返回本机工具列表 |
| P3.2 | `bridge/src/policy.ts`, `bridge/src/audit.ts`, `bridge/src/otp-display.ts` | P1.2 | 工具黑白名单过滤（默认禁用 `set_config_value`）、`audit.jsonl` 脱敏异步落盘、终端盒状高亮显示 `otp_challenge` | 禁用工具被过滤且拦截返回 `-32005`；日志无明文敏感字段 |
| P3.3 | `bridge/src/ws-client.ts`, `bridge/src/config.ts`, `bridge/src/index.ts` | P2.1, P3.1, P3.2 | Node 22 WS + 代理适配、25s 心跳、指数退避重连、`4001` 抢占处理、分片收发与优雅退出 | 能稳定连上本地 `wrangler dev` 并完成 `hello` 握手 |
| P3.4 | `scripts/gen-secrets.mjs`, `scripts/dc-bridge.service` | P2.2 | 交互生成 `DEVICE_TOKEN`、PBKDF2 密码哈希、`TOTP_SECRET` 与扫码 URI、静态客户端凭证及 systemd 模板 | 运行脚本可完整输出所有 Secret 与 `.env` 配置 |

### Phase 4：本地端到端自动化验收
| Task | 目标文件 | 前置依赖 | 核心实现要点 | 验收标准 |
| --- | --- | --- | --- | --- |
| P4.1 | `scripts/test-e2e.mjs` | Phase 2 & 3 | 编写自动化测试脚本，驱动本地 `wrangler dev` + `bridge` 执行下节 12 项端到端用例 | **12 项用例全部绿色通过** |

### Phase 5：Cloudflare 线上部署与真实客户端联调
| Task | 目标 | 前置依赖 | 核心实现要点 | 验收标准 |
| --- | --- | --- | --- | --- |
| P5.1 | Cloudflare 线上部署 | Phase 4 | 创建 `OAUTH_KV`，写入 Secrets，执行 `wrangler deploy` 并绑定自定义域名（可选） | `https://<domain>/health` 返回 `200` |
| P5.2 | 本机常驻 & 客户端联调 | P5.1 | 启用 `systemd --user` 托管 Bridge；使用 MCP Inspector 与目标 Web AI 客户端完成真实 OAuth 授权与工具调用 | 远端 AI 客户端成功调用 `list_directory` / `read_file` |

---

## 二、端到端自动化测试矩阵（`scripts/test-e2e.mjs` 12 项核心用例）

| 编号 | 用例名称 | 测试动作与预期结果 |
| --- | --- | --- |
| **T01** | 未授权拦截 | 无 Token `POST /mcp` -> 返回 `401`，`WWW-Authenticate` 含 `resource_metadata` 地址 |
| **T02** | 元数据发现 | 请求 `/.well-known/oauth-protected-resource` 与 `/.well-known/oauth-authorization-server` -> 校验 `issuer`、`S256`、`registration_endpoint` 完整 |
| **T03** | DCR 注册与校验 | `POST /register` 正常 `https://` 回调成功 (`201`)；提交 `javascript:` 或通配符回调被拒绝 (`400`) |
| **T04** | 静态客户端兼容 | 使用预置静态客户端（模拟 Gemini `https://vertexaisearch.cloud.google.com/oauth-redirect` + `client_secret_basic`）发起授权与换 Token 成功 |
| **T05** | 密码与 TOTP 防重放 | 错误密码被拒；错误 TOTP 被拒；同一 6 位 TOTP 码第二次提交被判定重放拒绝 |
| **T06** | 暴力破解锁定 | 连续 5 次输入错误凭据 -> 第 6 次请求直接返回 `429 Too Many Requests` |
| **T07** | Local OTP 模式验证 | 切换为 `local_otp`：触发 `/authorize/send-local-otp` 后 Bridge 收到 `otp_challenge`，用正确 6 位码通过授权，错误码被拒 |
| **T08** | PKCE `S256` 全流程 | 密码 + 验证码通过 `/authorize` 获取 `code`；错误 `code_verifier` 调 `/token` 报错；正确 `code_verifier` 成功换取 `access_token` 与 `refresh_token` |
| **T09** | MCP 真实调用与策略拦截 | 持 Bearer Token 依次调用 `initialize` -> `tools/list`（确认不含 `set_config_value`）-> `tools/call(list_directory)` 返回真实本机目录；强行调用 `set_config_value` 返回 `-32005` |
| **T10** | Refresh Token 轮换 | 使用 `refresh_token` 换取新 Token 成功；再次使用旧 `refresh_token` 报错失效 |
| **T11** | 大载荷分片重组 | 通过 `tools/call` 读取 >1 MiB 的本机测试文件 -> Bridge 分片发送、DO 完整重组并返回正确内容 |
| **T12** | 断线宽限与审计落盘 | 断开 Bridge 并在 3 秒内重连 -> 在途/排队请求自动恢复成功；断开超过 5 秒 -> 请求快速失败返回 `-32001`；校验 `~/.dc-cloudflare-bridge/audit.jsonl` 记录完整且敏感字段已脱敏 |

---

## 三、上线前安全自检 Checklist

- [ ] `wrangler.jsonc` 中 `new_sqlite_classes: ["DeviceRelayDO"]` 与 `global_fetch_strictly_public` 已正确配置，且无任何真实密钥硬编码入库。
- [ ] `AUTH_OTP_MODE` 在公网环境未设置为 `none`（应为 `totp`、`local_otp` 或 `both`）。
- [ ] `DEVICE_TOKEN` 与 `ADMIN_PASSWORD_HASH` 均已通过 `wrangler secret put` 加密存储，本地 `.env` 权限为 `0600`。
- [ ] Bridge 默认禁用 `set_config_value`，且上游 [DesktopCommanderMCP](../../../DesktopCommanderMCP) 的 `config.json` 已配置合理的 `allowedDirectories` 与 `blockedCommands`。
- [ ] 访问 `https://<domain>/authorize` 已确认无任何外部 CDN 请求且启用了 CSP 防嵌入保护。
