# 06 - 测试体系与验证规范

> 本文件为本项目测试体系的唯一权威文档。测试均基于真实组件（`wrangler dev` / 线上 Worker + `bridge/dist/index.js` + 上游 `DesktopCommanderMCP/dist/index.js`），不伪造 Mock 业务结果。

---

## 一、测试分层与执行命令

| 层级 | 命令 | 运行环境 | 说明 |
| --- | --- | --- | --- |
| **1. 静态类型检查** | `npm run typecheck` | 本地离线 | 同时对 `worker/` 与 `bridge/` 执行 `tsc --noEmit` |
| **2. Bridge 构建校验** | `npm run build` | 本地离线 | 编译 `bridge/src/*.ts` 至 `bridge/dist/*.js` |
| **3. Worker 打包演练** | `cd worker && HOME=/tmp ./node_modules/.bin/wrangler deploy --dry-run --outdir /tmp/dc-worker-dryrun` | 本地离线 | 验证 Worker 捆绑大小与 DO 绑定无误 |
| **4. 本地 E2E 套件** | `npm run test:e2e` | 本地进程（无需外网） | 启动本地 `wrangler dev --local` + 真实 Bridge + 真实上游进程，执行 **12 项**完整闭环用例（[scripts/test-e2e.mjs](../scripts/test-e2e.mjs)） |
| **5. 线上生产实测** | `npm run test:live` | 需外网 + 在线 Bridge | 针对 `https://dc.monci.top` 执行 **9 项**真实公网 HTTPS 测试（[scripts/test-live.mjs](../scripts/test-live.mjs)） |

---

## 二、本地端到端测试矩阵（`scripts/test-e2e.mjs` — 12 项）

| 编号 | 用例名称 | 覆盖范围与预期结果 |
| --- | --- | --- |
| **T01** | 未授权拦截 | 无 Token `POST /mcp` → `401`，`WWW-Authenticate` 含 `resource_metadata` |
| **T02** | 元数据发现 | `/.well-known/oauth-protected-resource` 与 `/.well-known/oauth-authorization-server` 字段完整 |
| **T03** | DCR 注册与校验 | `POST /register` 合法 `https://` 回调返回 `201`；`javascript:` / 通配符被拒 (`400`) |
| **T04** | 静态客户端兼容 | 预置 `gemini-web`（`https://vertexaisearch.cloud.google.com/oauth-redirect` + Basic Auth）授权与换 Token 成功 |
| **T05** | 密码与 TOTP 防重放 | 错误密码 / 错误 TOTP 被拒；同一步长 TOTP 二次提交被防重放拦截 |
| **T06** | 暴力破解锁定 | 连续 5 次错误凭据后，第 6 次请求返回 `429 Too Many Requests` |
| **T07** | Local OTP 模式验证 | `AUTH_OTP_MODE=local_otp` 下触发 `/authorize/send-local-otp`，Bridge 接收 `otp_challenge` 后用正确 6 位码通过 |
| **T08** | PKCE `S256` 全流程 | 授权码绑定 PKCE，错误 `code_verifier` 换 Token 被拒，正确 `code_verifier` 成功 |
| **T09** | MCP 真实调用与策略拦截 | `initialize` → `tools/list`（不含 `set_config_value`）→ `list_directory` 返回真实目录；强行调用 `set_config_value` 返回 `-32005` |
| **T10** | Refresh Token 轮换 | `RT1 → RT2` 轮换成功；`POST /revoke` 吊销后对应 Access Token 返回 `401` |
| **T11** | 大载荷分片重组 | 读取 >1 MiB 测试文件 → Bridge 与 `DeviceRelayDO` 按 900 KB 分片重组完整返回 |
| **T12** | 断线宽限与审计落盘 | 断线 <5s 重连恢复；断线 >5s 快速失败 (`-32001`)；校验隔离目录 `audit.jsonl` 脱敏字段 |

---

## 三、线上生产实测矩阵（`scripts/test-live.mjs` — 9 项）

| 编号 | 用例名称 | 覆盖范围与预期结果 |
| --- | --- | --- |
| **L01** | 线上 `/health` 检查 | `ok: true`、`bridgeOnline: true`、`otpMode: "totp"` |
| **L02** | 未授权 `401` 与元数据 | 公网 `POST /mcp` 返回 `401` 与 `WWW-Authenticate`，两个 `.well-known` 端点 `issuer` 一致 |
| **L03** | DCR 注册与非法回调 | 公网 `POST /register` 正常注册 `201`，非法 `javascript:` 返回 `400` |
| **L04** | 授权页安全头与零 CDN | `/authorize` 返回 `Content-Security-Policy: ... frame-ancestors 'none'`、`X-Frame-Options: DENY`，无外链脚本/样式 |
| **L05** | OAuth 2.1 PKCE 授权 | 使用当前 TOTP 步长完成授权，错误 `code_verifier` 被拒，正确 `code_verifier` 换取 Token |
| **L06** | TOTP 防重放 + Gemini 客户端 | 复用 `L05` 同一步长 TOTP 返回 `401`；随后用下一有效步长完成 `gemini-web` Basic Auth 授权（同时清零失败计数） |
| **L07** | 线上 `/mcp` 真实调用与拦截 | `initialize`、`tools/list`、`list_directory` 返回真实内容、`set_config_value` 返回 `-32005` |
| **L08** | Refresh 轮换与 `/revoke` | 轮换新 Token 并调 `ping` 验证；随后调用 `/revoke` 清理测试生成的所有 Token |
| **L09** | 本机审计日志校验 | 检查 `~/.dc-cloudflare-bridge/audit.jsonl` 存在最新 `list_directory` (`ok`) 与 `set_config_value` (`denied`) 记录 |

---

## 四、测试编写与运行约定

1. **隔离 `HOME`**：`test-e2e.mjs` 必须把 `HOME` 指向 `/tmp` 下的临时目录并在结束后清理，防止污染宿主 `~/.claude-server-commander/` 或 `~/.dc-cloudflare-bridge/`。
2. **传入本地 `PUBLIC_ORIGIN`**：因 `worker/wrangler.jsonc` 配置了 `custom_domain: true`，启动 `wrangler dev --local` 时必须传 `--var PUBLIC_ORIGIN:http://127.0.0.1:<port>`（详见 [known-issues.md](./known-issues.md#ki-03)）。
3. **TOTP 防重放与防爆破注意**：`test-live.mjs` 禁止连续触发 5 次错误认证（否则会触发 15 分钟 IP 锁定）；由于 TOTP 存在 90 秒防重放窗口，若需连续多次重跑 `npm run test:live`，每次间隔需 **大于 30 秒**（跨过一个 TOTP 步长窗口）。
4. **凭据读取规范**：`test-live.mjs` 仅从环境变量（`LIVE_ADMIN_PASSWORD` / `LIVE_TOTP_SECRET` 等）或 `~/.dc-cloudflare-bridge/credentials.json` 读取凭据，严禁在测试脚本中硬编码真实密钥。
5. **同时兼容 JSON 与 SSE**：对 `POST /mcp` 的测试客户端（`mcpRpc`）需同时支持 `application/json` 响应体与 `text/event-stream` 中的 `data: {...}` 行解析。
6. **修改源码后的最小验收**：改动 `worker/` 或 `bridge/` 后，至少执行 `npm run build && npm run typecheck && npm run test:e2e`。
