import type { AuthOtpMode } from "./types.js";

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface AuthorizePageParams {
  authReqId: string;
  csrfToken: string;
  clientId: string;
  clientName?: string;
  redirectUri: string;
  scopes: string[];
  otpMode: AuthOtpMode;
  errorMessage?: string;
  statusCode?: number;
}

export function renderAuthorizePage(params: AuthorizePageParams): Response {
  const {
    authReqId,
    csrfToken,
    clientId,
    clientName,
    redirectUri,
    scopes,
    otpMode,
    errorMessage,
    statusCode = 200,
  } = params;

  const showTotp = otpMode === "totp" || otpMode === "both";
  const showLocalOtp = otpMode === "local_otp" || otpMode === "both";
  const scopeText = scopes.length > 0 ? scopes.join(" ") : "mcp:tools";

  const errorBanner = errorMessage
    ? `<div class="alert error" role="alert">${escapeHtml(errorMessage)}</div>`
    : "";

  const totpField = showTotp
    ? `
      <div class="field">
        <label for="totp_code">TOTP 动态验证码 (6 位)</label>
        <input id="totp_code" name="totp_code" type="text" inputmode="numeric" pattern="\\d{6}" maxlength="6" autocomplete="one-time-code" required placeholder="输入 Authenticator 6 位数字" />
      </div>
    `
    : "";

  const localOtpField = showLocalOtp
    ? `
      <div class="field">
        <label for="local_otp_code">本机终端一次性验证码 (6 位)</label>
        <div class="otp-row">
          <input id="local_otp_code" name="local_otp_code" type="text" inputmode="numeric" pattern="\\d{6}" maxlength="6" autocomplete="one-time-code" required placeholder="点击右侧发送后查看本机终端" />
          <button type="button" id="send-otp-btn" class="btn secondary">发送验证码到本机</button>
        </div>
        <div id="otp-status" class="hint"></div>
      </div>
    `
    : "";

  const localOtpScript = showLocalOtp
    ? `
      <script>
        (function() {
          var btn = document.getElementById('send-otp-btn');
          var statusEl = document.getElementById('otp-status');
          if (!btn || !statusEl) return;
          var cooldownTimer = null;

          function setCooldown(sec) {
            if (cooldownTimer) clearInterval(cooldownTimer);
            var left = sec;
            btn.disabled = true;
            btn.textContent = '已发送 (' + left + 's)';
            cooldownTimer = setInterval(function() {
              left -= 1;
              if (left <= 0) {
                clearInterval(cooldownTimer);
                cooldownTimer = null;
                btn.disabled = false;
                btn.textContent = '重新发送到本机';
              } else {
                btn.textContent = '已发送 (' + left + 's)';
              }
            }, 1000);
          }

          btn.addEventListener('click', function() {
            btn.disabled = true;
            statusEl.textContent = '正在向本机 Bridge 推送验证码...';
            statusEl.className = 'hint';
            fetch('/authorize/send-local-otp', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify({
                auth_req_id: ${JSON.stringify(authReqId)},
                csrf_token: ${JSON.stringify(csrfToken)}
              })
            })
            .then(function(res) {
              return res.json().then(function(data) {
                return { ok: res.ok, status: res.status, data: data };
              });
            })
            .then(function(r) {
              if (r.ok) {
                statusEl.textContent = '验证码已发送至本机终端，有效期 180 秒。';
                statusEl.className = 'hint ok';
                setCooldown(30);
              } else {
                statusEl.textContent = (r.data && r.data.error) ? r.data.error : ('发送失败 (' + r.status + ')');
                statusEl.className = 'hint err';
                btn.disabled = false;
              }
            })
            .catch(function() {
              statusEl.textContent = '网络请求失败，请检查连接后重试。';
              statusEl.className = 'hint err';
              btn.disabled = false;
            });
          });
        })();
      </script>
    `
    : "";

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Desktop Commander - OAuth 2.1 授权确认</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background: #0f172a;
      color: #e2e8f0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      width: 100%;
      max-width: 460px;
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 14px;
      padding: 28px;
      box-shadow: 0 20px 40px rgba(0, 0, 0, 0.45);
    }
    h1 {
      margin: 0 0 6px;
      font-size: 20px;
      color: #f8fafc;
    }
    .subtitle {
      margin: 0 0 18px;
      font-size: 13px;
      color: #94a3b8;
    }
    .meta {
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 10px;
      padding: 12px 14px;
      margin-bottom: 18px;
      font-size: 13px;
      line-height: 1.6;
      word-break: break-all;
    }
    .meta div { margin-bottom: 4px; }
    .meta div:last-child { margin-bottom: 0; }
    .meta span.k { color: #94a3b8; }
    .meta span.v { color: #38bdf8; font-family: ui-monospace, monospace; }
    .alert {
      padding: 10px 12px;
      border-radius: 8px;
      margin-bottom: 16px;
      font-size: 13px;
    }
    .alert.error {
      background: rgba(239, 68, 68, 0.15);
      border: 1px solid rgba(239, 68, 68, 0.5);
      color: #fca5a5;
    }
    .field { margin-bottom: 16px; }
    label {
      display: block;
      margin-bottom: 6px;
      font-size: 13px;
      font-weight: 500;
      color: #cbd5e1;
    }
    input[type="password"], input[type="text"] {
      width: 100%;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid #475569;
      background: #0f172a;
      color: #f8fafc;
      font-size: 15px;
    }
    input:focus {
      outline: none;
      border-color: #38bdf8;
    }
    .otp-row {
      display: flex;
      gap: 8px;
      align-items: stretch;
    }
    .otp-row input { flex: 1; }
    .actions {
      display: flex;
      gap: 10px;
      margin-top: 20px;
    }
    .btn {
      padding: 10px 14px;
      border-radius: 8px;
      border: none;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }
    .btn.primary {
      flex: 1;
      background: #0284c7;
      color: #ffffff;
    }
    .btn.primary:hover { background: #0369a1; }
    .btn.secondary {
      background: #334155;
      color: #e2e8f0;
    }
    .btn.secondary:hover { background: #475569; }
    .btn:disabled { opacity: 0.6; cursor: not-allowed; }
    .hint {
      margin-top: 6px;
      font-size: 12px;
      color: #94a3b8;
    }
    .hint.ok { color: #86efac; }
    .hint.err { color: #fca5a5; }
    .warn {
      margin-top: 16px;
      font-size: 12px;
      color: #fbbf24;
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <main class="card">
    <h1>远程设备访问授权</h1>
    <p class="subtitle">远端 AI 客户端申请通过 OAuth 2.1 访问你的本机 Desktop Commander。</p>
    <div class="meta">
      <div><span class="k">客户端名称：</span><span class="v">${escapeHtml(clientName || clientId)}</span></div>
      <div><span class="k">Client ID：</span><span class="v">${escapeHtml(clientId)}</span></div>
      <div><span class="k">回调地址：</span><span class="v">${escapeHtml(redirectUri)}</span></div>
      <div><span class="k">申请权限：</span><span class="v">${escapeHtml(scopeText)}</span></div>
    </div>
    ${errorBanner}
    <form method="POST" action="/authorize">
      <input type="hidden" name="auth_req_id" value="${escapeHtml(authReqId)}" />
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
      <div class="field">
        <label for="password">管理密码</label>
        <input id="password" name="password" type="password" autocomplete="current-password" required placeholder="输入你的管理密码" />
      </div>
      ${totpField}
      ${localOtpField}
      <div class="actions">
        <button type="submit" name="decision" value="deny" formnovalidate class="btn secondary">拒绝</button>
        <button type="submit" name="decision" value="approve" class="btn primary">验证并授权</button>
      </div>
    </form>
    <p class="warn">注意：授权后该客户端将可调用本机文件与终端工具（受 Bridge 策略限制）。请确认回调地址与客户端身份可信。</p>
  </main>
  ${localOtpScript}
</body>
</html>`;

  return new Response(html, {
    status: statusCode,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}

export function renderErrorPage(title: string, message: string, status: number = 400): Response {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background: #0f172a;
      color: #e2e8f0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      max-width: 440px;
      width: 100%;
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 14px;
      padding: 24px;
    }
    h1 { margin: 0 0 10px; font-size: 18px; color: #fca5a5; }
    p { margin: 0; font-size: 14px; line-height: 1.6; color: #cbd5e1; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;

  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
      "Cache-Control": "no-store",
    },
  });
}
