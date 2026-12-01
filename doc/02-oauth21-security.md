# 02 - OAuth 2.1 授权与安全门禁设计

## 一、OAuth 2.1 全链路交互时序

```mermaid
sequenceDiagram
    participant C as "AI 客户端 (Gemini / Claude / Inspector)"
    participant W as "Worker OAuth & /mcp"
    participant KV as "OAUTH_KV"
    participant DO as "DeviceRelayDO"
    participant U as "用户浏览器"
    participant B as "本机 Bridge 终端"

    C->>W: POST /mcp (无 Token)
    W-->>C: 401 Unauthorized\nWWW-Authenticate: Bearer resource_metadata=".../oauth-protected-resource"

    C->>W: GET /.well-known/oauth-protected-resource
    W-->>C: 200 { resource, authorization_servers, scopes_supported }

    C->>W: GET /.well-known/oauth-authorization-server
    W-->>C: 200 { authorization_endpoint, token_endpoint, registration_endpoint, code_challenge_methods_supported: ["S256"] }

    opt 动态客户端注册 (DCR)
        C->>W: POST /register (redirect_uris, client_name)
        W->>KV: 写入客户端元数据 (ratelimit:dcr:ip 限流)
        W-->>C: 201 { client_id, client_secret? }
    end

    C->>U: 重定向至 /authorize?response_type=code&client_id=...&code_challenge=...&code_challenge_method=S256
    U->>W: GET /authorize
    W->>KV: 生成 csrf:<token> (TTL 300s)
    W-->>U: 200 登录与授权确认页 (展示 client_id / redirect_uri / scope)

    opt 若 AUTH_OTP_MODE 为 local_otp 或 both
        U->>W: POST /authorize/send-local-otp (csrf_token)
        W->>KV: 写入 local_otp:<authReqId> (6位码哈希, TTL 180s)
        W->>DO: 推送 otp_challenge
        DO->>B: WSS 下发 otp_challenge
        B-->>B: 终端高亮打印 6 位一次性验证码
    end

    U->>W: POST /authorize (password + otp_code + csrf_token + approve=true)
    W->>W: 校验限流 -> 校验 CSRF -> PBKDF2 密码 -> TOTP/LocalOTP
    W->>KV: 签发一次性 authorization_code (TTL 300s, 绑定 PKCE)
    W-->>U: 302 Redirect -> redirect_uri?code=...&state=...

    C->>W: POST /token (code + code_verifier + client_id/secret)
    W->>KV: 验证并消费 code, 校验 SHA256(code_verifier)==code_challenge
    W->>KV: 签发 access_token (1h) + refresh_token (30d)
    W-->>C: 200 { access_token, refresh_token, expires_in: 3600 }

    C->>W: POST /mcp (Authorization: Bearer access_token)
    W->>KV: 校验 Token 有效性 & Scope
    W->>DO: 转发 MCP JSON-RPC 请求
```

---

## 二、标准发现端点与客户端兼容逻辑

### 1. 受保护资源元数据（RFC 9728）
未带 Token 或 Token 无效访问 `/mcp` 时，返回 HTTP `401` 并附带 Header：
```http
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer resource_metadata="https://<origin>/.well-known/oauth-protected-resource"
```

`GET /.well-known/oauth-protected-resource` 返回体：
```json
{
  "resource": "https://<origin>/mcp",
  "authorization_servers": ["https://<origin>"],
  "scopes_supported": ["mcp:tools", "offline_access"],
  "bearer_methods_supported": ["header"]
}
```

### 2. 授权服务器元数据（RFC 8414）
`GET /.well-known/oauth-authorization-server` 返回体：
```json
{
  "issuer": "https://<origin>",
  "authorization_endpoint": "https://<origin>/authorize",
  "token_endpoint": "https://<origin>/token",
  "registration_endpoint": "https://<origin>/register",
  "revocation_endpoint": "https://<origin>/revoke",
  "response_types_supported": ["code"],
  "grant_types_supported": ["authorization_code", "refresh_token"],
  "code_challenge_methods_supported": ["S256"],
  "token_endpoint_auth_methods_supported": ["none", "client_secret_post", "client_secret_basic"],
  "scopes_supported": ["mcp:tools", "offline_access"],
  "client_id_metadata_document_supported": true
}
```

### 3. 三种客户端注册机制全兼容
| 客户端类型 | 实现方式 | 业务逻辑与安全约束 |
| --- | --- | --- |
| **DCR 动态注册** (`POST /register`) | 由 `@cloudflare/workers-oauth-provider` 提供并加外层限流 | 校验 `redirect_uris` 仅允许 `https://...` 或本地调试 `http://localhost:*` / `http://127.0.0.1:*`；拒绝 `javascript:`、`data:`、通配符；按 IP 限制每小时最多 20 次注册 |
| **CIMD 元数据文档** | 开启 `clientIdMetadataDocumentEnabled: true` | 当 `client_id` 为 `https://...` URL 时，由 Provider 拉取客户端公开元数据文档校验 `redirect_uris` |
| **预置静态客户端** (`STATIC_CLIENTS_JSON`) | 在 `oauth.ts` 中启动时解析 Wrangler Secret 并注入客户端查询器 | 专为不支持 DCR 的平台（如 Gemini Connected Apps / Enterprise）预置，默认包含回调 `https://vertexaisearch.cloud.google.com/oauth-redirect`，支持 `client_secret_basic`、`client_secret_post` 与 `none` |

`STATIC_CLIENTS_JSON` Secret 示例结构（`client_secret_sha256` 为明文 `client_secret` 的 SHA-256 十六进制摘要）：
```json
[
  {
    "client_id": "gemini-web",
    "client_secret_sha256": "<sha256_hex_of_client_secret>",
    "client_name": "gemini-web",
    "redirect_uris": ["https://vertexaisearch.cloud.google.com/oauth-redirect"],
    "token_endpoint_auth_method": "client_secret_basic"
  }
]
```

---

## 三、`@cloudflare/workers-oauth-provider` 集成思路（`oauth.ts`）

采用单 Worker 架构简化部署（同时兼容 Free 套餐），在 `index.ts` 中由 `OAuthProvider`（或组合 `OAuthAuthorizationServer` + `OAuthResourceServer`）统一接管：

1. **公开路由直通**：`/health`、`/.well-known/*`、`/device/connect`（独立走 `DEVICE_TOKEN` 校验）不经 Bearer Access Token 拦截。
2. **授权页路由**：`/authorize` 与 `/authorize/send-local-otp` 由自定义 `authorizeHandler` 接管，完成密码 + 验证码 + Consent 确认后调用 `completeAuthorization(...)` 生成 `authorization_code` 并重定向回客户端。
3. **Token 与注册路由**：`/register`、`/token`、`/revoke` 交由 `@cloudflare/workers-oauth-provider` 内核处理（强制校验 PKCE `S256`、Refresh Token Rotation、静态客户端凭证匹配）。
4. **受保护 API 路由**：`/mcp` 必须通过 `validateToken` 校验，校验成功后将解析出的 `{ userId, clientId, scope }` 注入上下文传递给 `mcp-handler.ts`。

---

## 四、核心安全模块 `auth-verify.ts` 业务逻辑与实现细节

### 1. 管理密码校验（PBKDF2-SHA256）
- Secret `ADMIN_PASSWORD_HASH` 格式：`pbkdf2$100000$<salt_b64>$<hash_b64>`。
- 验证流程：
  1. 解析迭代次数、Salt、目标 Hash 字节数组；
  2. 使用 Web Crypto `crypto.subtle.importKey("raw", ...)` + `deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, ...)` 计算 256-bit 摘要；
  3. 使用常量时间比较函数 `constantTimeEqual(a, b)`（基于逐字节 XOR 累积，不提前 `return`）比对，防止时序侧信道攻击。

### 2. 动态验证码模式（`AUTH_OTP_MODE`）

支持 4 种模式（默认 `totp`）：

| `AUTH_OTP_MODE` | 校验内容 | 适用场景 |
| --- | --- | --- |
| `totp`（默认） | 管理密码 + RFC 6238 6 位 TOTP | 本机离线时也能预授权，手机 Authenticator 取码 |
| `local_otp` | 管理密码 + 本机终端实时推送 6 位一次性码 | 必须人在电脑旁看到终端输出才能放行 |
| `both` | 管理密码 + TOTP + 本机终端 6 位码 | 最高安全级别（双因子 + 物理在场证明） |
| `none` | 仅管理密码 | 仅限本地开发或临时排障，不建议公网开启 |

#### TOTP（RFC 6238）实现思路：
- 纯 Web Crypto `HMAC-SHA1` 实现，不引入 Node-only 加密库：
  1. 将 Base32 密钥 `TOTP_SECRET` 解码为 `Uint8Array`。
  2. 计算当前步长 `currentStep = Math.floor(Date.now() / 1000 / 30)`，遍历 `step` ∈ `[currentStep - 1, currentStep, currentStep + 1]`（允许 ±30 秒时钟偏移）。
  3. 构造 8 字节大端序 `counter`，用 `HMAC-SHA1` 生成 20 字节摘要，执行动态截断（`offset = hmac[19] & 0x0f`）得到 6 位数字字符串。
  4. **防重放检查**：命中后查询 `OAUTH_KV.get("totp:used:" + matchedStep)`；若已存在则判定为重放攻击直接拒绝；否则写入 `OAUTH_KV.put("totp:used:" + matchedStep, "1", { expirationTtl: 90 })`。

#### Local OTP 实现思路（`/authorize/send-local-otp`）：
1. 校验请求携带的 `csrf_token` 与 `auth_req_id` 是否匹配，且 `AUTH_OTP_MODE` 为 `local_otp` 或 `both`。
2. 频控：同一个 `auth_req_id` 至少间隔 30 秒才允许重新下发。
3. 使用 `crypto.getRandomValues` 生成均匀分布的 6 位数字验证码 `otp`（`000000`–`999999`）。
4. 将 `SHA-256(otp + ":" + authReqId)` 存入 `OAUTH_KV` 键 `local_otp:<authReqId>`（TTL **180 秒**，结构 `{ codeHash, attempts: 0, maxAttempts: 5 }`）。
5. 调用 `DeviceRelayDO` 的 `/internal/otp` 推送 `{ type: "otp_challenge", challengeId: authReqId, otp, clientName, clientId, requesterIp, expiresInSec: 180 }` 到本机 Bridge 终端显示。
6. 若本机 Bridge 当前不在线，`send-local-otp` 返回 `503` 提示“本机 Bridge 离线，无法接收终端验证码”。
7. 提交 `/authorize` 核验时：比对哈希；错误则递增 `attempts`（超过 5 次立即删除该 Key）；通过后立即 `OAUTH_KV.delete("local_otp:" + authReqId)` 确保单次消费。

### 3. CSRF 防护与爆破锁定
- **CSRF 绑定**：`GET /authorize` 生成随机 32 字节 `csrfToken`，写入 `OAUTH_KV`（`csrf:<csrfToken>`，TTL **300 秒**，值绑定 `authReqId`），同时下发 `Set-Cookie: dc_csrf=<csrfToken>; HttpOnly; Secure; SameSite=Lax; Path=/authorize; Max-Age=300`。`POST /authorize` 时同时校验表单隐藏域 `csrf_token`、Cookie 值与 KV 记录三者一致，用后即删。
- **失败限流锁定**：
  - 记录维度：`ratelimit:auth:ip:<ip>` 与 `ratelimit:auth:global`。
  - 任意密码或验证码校验失败时计数 `+1`（窗口 15 分钟）；当 `count >= 5` 时触发锁定，后续 15 分钟内直接返回 HTTP `429 Too Many Requests` 与剩余解锁秒数。
  - 验证成功时清除对应 IP 的失败计数。

---

## 五、`login-ui.ts` 页面交互与防 XSS 规范

- **零外部资源**：全部 HTML / CSS / 极简原生 JS 内联在响应中，不加载任何第三方 CDN 字体或脚本，确保在代理/离线/严格 CSP 下稳定渲染。
- **严格转义**：所有来自 URL 查询参数或客户端注册信息的字段（`client_id`、`client_name`、`redirect_uri`、`scope`）渲染前必须经过 `escapeHtml()` 转义（`& < > " '`）。
- **CSP 响应头**：下发 `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'`，杜绝 Clickjacking 与外联泄露。
- **动态表单**：根据 `AUTH_OTP_MODE` 动态展示：
  - `totp`：密码框 + 6 位 TOTP 数字输入框；
  - `local_otp`：密码框 + “发送验证码到本机终端”按钮（AJAX 调用 `/authorize/send-local-otp`）+ 6 位终端验证码输入框；
  - `both`：密码框 + TOTP 输入框 + 本机终端验证码发送按钮与输入框。

---

## 六、Token 生命周期与 `OAUTH_KV` / `OAuthStoreDO` 键空间

> **存储说明**：运行时 `env.OAUTH_KV` 默认由 `OAuthStoreDO`（SQLite Durable Object）通过 `KVNamespace` 适配层提供强一致存储；若环境中直接绑定了原生 KV，则优先使用原生 `OAUTH_KV`。

| 键前缀 / 键名 | 用途 | TTL |
| --- | --- | --- |
| `client:<clientId>` | DCR / 静态客户端 / CIMD 客户端元数据 | 长期（CIMD 缓存 3600 秒） |
| `meta:static_clients_hash` | `STATIC_CLIENTS_JSON` 同步指纹，避免重复写入 | 长期 |
| `auth_req:<authReqId>` | 挂起的 `/authorize` 请求上下文（含 PKCE、state） | 300 秒（5 分钟） |
| `csrf:<csrfToken>` | 授权表单防跨站请求伪造令牌 | 300 秒（5 分钟） |
| `grant:<userId>:<grantId>` | 授权 Grant、一次性授权码与 Refresh Token 轮换状态 | 授权码 600 秒；换取 Token 后长期保存 |
| `token:<userId>:<grantId>:<tokenId>` | Access Token 记录（对应 clientId / scope / userId） | 3600 秒（1 小时） |
| `totp:used:<timeStep>` | 已消费 TOTP 时间步防重放标记 | 90 秒 |
| `local_otp:<authReqId>` | 本机终端一次性验证码哈希与尝试次数 | 180 秒（3 分钟） |
| `ratelimit:auth:ip:<ip>` | 单 IP 授权失败计数与锁定状态 | 900 秒（15 分钟） |
| `ratelimit:auth:global` | 全局异常暴力破解保护计数 | 900 秒（15 分钟） |
| `ratelimit:dcr:ip:<ip>` | 动态客户端注册频控计数 | 3600 秒（1 小时） |

**紧急吊销机制**：
- 单个客户端退出/解绑：调用 `POST /revoke`。
- 全局紧急熔断：轮换 `DEVICE_TOKEN` Secret 立即踢下线本机 Bridge，或清理 `OAuthStoreDO` 中的 `token:` / `grant:` 前缀键值。

---

## 七、Bridge 端工具权限控制与脱敏审计

> 本节内容由 [04-bridge-and-ops.md](./04-bridge-and-ops.md) 统一维护（单源权威），包括 `DC_DISABLED_TOOLS` / `DC_ALLOWED_TOOLS` 过滤策略、`set_config_value` 默认拦截（`-32005`）以及 `~/.dc-cloudflare-bridge/audit.jsonl` 脱敏审计格式。
