import type { AuthRequest, ClientInfo } from "@cloudflare/workers-oauth-provider";
import {
  checkAuthRateLimit,
  checkDcrRateLimit,
  clearAuthFailures,
  createCsrfToken,
  createLocalOtp,
  randomHex,
  recordAuthFailure,
  resolveAuthOtpMode,
  sha256Hex,
  validateRedirectUri,
  verifyCsrfToken,
  verifyLocalOtp,
  verifyPbkdf2Password,
  verifyTotpCode,
} from "./auth-verify.js";
import { renderAuthorizePage, renderErrorPage } from "./login-ui.js";
import type { AuthProps, Env, StaticClientConfig } from "./types.js";

const AUTH_REQ_TTL_SEC = 300;
const CIMD_CACHE_TTL_SEC = 3600;
const STATIC_CLIENTS_SYNC_KEY = "meta:static_clients_hash";

export const SUPPORTED_SCOPES = ["mcp:tools", "offline_access"];

interface StoredAuthRequest {
  authReq: AuthRequest;
  clientName?: string;
}

export function getPublicOrigin(request: Request, env: Env): string {
  if (env.PUBLIC_ORIGIN && env.PUBLIC_ORIGIN.trim()) {
    return env.PUBLIC_ORIGIN.trim().replace(/\/+$/, "");
  }
  return new URL(request.url).origin;
}

export function getClientIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) return xff.split(",")[0].trim();
  return "127.0.0.1";
}

function parseCookies(header: string | null): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) result[key] = decodeURIComponent(val);
  }
  return result;
}

function buildCsrfCookie(token: string, request: Request): string {
  const isHttps = new URL(request.url).protocol === "https:";
  const secureFlag = isHttps ? "; Secure" : "";
  return `dc_csrf=${encodeURIComponent(token)}; HttpOnly${secureFlag}; SameSite=Lax; Path=/authorize; Max-Age=300`;
}

export function handleProtectedResourceMetadata(request: Request, env: Env): Response {
  const origin = getPublicOrigin(request, env);
  return new Response(
    JSON.stringify({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      scopes_supported: SUPPORTED_SCOPES,
      bearer_methods_supported: ["header"],
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=300",
      },
    }
  );
}

export function handleAuthServerMetadata(request: Request, env: Env): Response {
  const origin = getPublicOrigin(request, env);
  return new Response(
    JSON.stringify({
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      revocation_endpoint: `${origin}/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: [
        "none",
        "client_secret_post",
        "client_secret_basic",
      ],
      scopes_supported: SUPPORTED_SCOPES,
      client_id_metadata_document_supported: true,
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=300",
      },
    }
  );
}

/**
 * Syncs STATIC_CLIENTS_JSON into OAUTH_KV (`client:<id>`) only when the raw
 * configuration hash changes, minimizing KV write operations on Free plans.
 */
export async function ensureStaticClientsSynced(env: Env): Promise<void> {
  const raw = env.STATIC_CLIENTS_JSON?.trim();
  if (!raw) return;

  const configHash = await sha256Hex(raw);
  const storedHash = await env.OAUTH_KV.get(STATIC_CLIENTS_SYNC_KEY);
  if (storedHash === configHash) {
    return;
  }

  let parsed: StaticClientConfig[];
  try {
    parsed = JSON.parse(raw) as StaticClientConfig[];
    if (!Array.isArray(parsed)) return;
  } catch {
    return;
  }

  for (const item of parsed) {
    if (!item?.client_id || !Array.isArray(item.redirect_uris)) continue;
    const authMethod =
      item.token_endpoint_auth_method ||
      (item.client_secret || item.client_secret_sha256 ? "client_secret_basic" : "none");

    let clientSecretHash: string | undefined;
    if (authMethod !== "none") {
      if (item.client_secret_sha256) {
        clientSecretHash = item.client_secret_sha256;
      } else if (item.client_secret) {
        clientSecretHash = await sha256Hex(item.client_secret);
      }
    }

    const clientInfo: ClientInfo = {
      clientId: item.client_id,
      clientName: item.client_name || item.client_id,
      redirectUris: item.redirect_uris.filter(validateRedirectUri),
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      tokenEndpointAuthMethod: authMethod,
      ...(clientSecretHash ? { clientSecret: clientSecretHash } : {}),
    };

    await env.OAUTH_KV.put(`client:${item.client_id}`, JSON.stringify(clientInfo));
  }

  await env.OAUTH_KV.put(STATIC_CLIENTS_SYNC_KEY, configHash);
}

/**
 * Supports Client ID Metadata Documents (CIMD): if client_id is an HTTPS URL
 * and not yet in OAUTH_KV, fetches and validates the metadata JSON and caches it.
 */
export async function ensureCimdClientCached(
  env: Env,
  clientId: string
): Promise<void> {
  if (!clientId.startsWith("https://")) {
    return;
  }

  const existing = await env.OAUTH_KV.get(`client:${clientId}`);
  if (existing) {
    return;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(clientId);
    if (parsedUrl.protocol !== "https:" || !parsedUrl.hostname) return;
  } catch {
    return;
  }

  const resp = await fetch(parsedUrl.toString(), {
    headers: { Accept: "application/json" },
  });
  if (!resp.ok) {
    return;
  }

  const doc = (await resp.json()) as {
    client_id?: string;
    client_name?: string;
    redirect_uris?: string[];
  };

  if (doc.client_id !== clientId || !Array.isArray(doc.redirect_uris)) {
    return;
  }

  const validRedirects = doc.redirect_uris.filter(validateRedirectUri);
  if (validRedirects.length === 0) {
    return;
  }

  const clientInfo: ClientInfo = {
    clientId,
    clientName: doc.client_name || parsedUrl.hostname,
    redirectUris: validRedirects,
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "none",
  };

  await env.OAUTH_KV.put(`client:${clientId}`, JSON.stringify(clientInfo), {
    expirationTtl: CIMD_CACHE_TTL_SEC,
  });
}

/**
 * Guards POST /register (DCR RFC 7591) with IP rate limiting and strict redirect_uri validation.
 */
export async function guardClientRegistration(
  request: Request,
  env: Env
): Promise<{ ok: true; forwardRequest: Request } | { ok: false; response: Response }> {
  const ip = getClientIp(request);
  const allowed = await checkDcrRateLimit(env.OAUTH_KV, ip);
  if (!allowed) {
    return {
      ok: false,
      response: new Response(
        JSON.stringify({
          error: "invalid_request",
          error_description: "Too many client registrations from this IP",
        }),
        { status: 429, headers: { "Content-Type": "application/json" } }
      ),
    };
  }

  const rawBody = await request.text();
  let parsed: { redirect_uris?: unknown };
  try {
    parsed = JSON.parse(rawBody) as { redirect_uris?: unknown };
  } catch {
    return {
      ok: false,
      response: new Response(
        JSON.stringify({
          error: "invalid_client_metadata",
          error_description: "Invalid JSON body",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      ),
    };
  }

  if (
    !Array.isArray(parsed.redirect_uris) ||
    parsed.redirect_uris.length === 0 ||
    !parsed.redirect_uris.every((u) => typeof u === "string" && validateRedirectUri(u))
  ) {
    return {
      ok: false,
      response: new Response(
        JSON.stringify({
          error: "invalid_redirect_uri",
          error_description:
            "All redirect_uris must be valid https:// URLs or http://localhost / http://127.0.0.1 URLs without wildcards",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      ),
    };
  }

  const forwardRequest = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: rawBody,
  });
  return { ok: true, forwardRequest };
}

export async function handleAuthorizeGet(request: Request, env: Env): Promise<Response> {
  const helpers = env.OAUTH_PROVIDER;
  if (!helpers) {
    return renderErrorPage("服务配置错误", "OAuthProvider helpers 未初始化", 500);
  }

  await ensureStaticClientsSynced(env);
  const url = new URL(request.url);
  const preClientId = url.searchParams.get("client_id");
  if (preClientId) {
    await ensureCimdClientCached(env, preClientId);
  }

  let authReq: AuthRequest;
  try {
    authReq = await helpers.parseAuthRequest(request);
  } catch (err) {
    return renderErrorPage(
      "无效的授权请求",
      err instanceof Error ? err.message : "无法解析 OAuth 授权参数",
      400
    );
  }

  if (authReq.responseType !== "code") {
    return renderErrorPage("不支持的授权模式", "OAuth 2.1 仅支持 authorization_code 模式", 400);
  }

  // OAuth 2.1 requires PKCE with S256
  if (!authReq.codeChallenge || authReq.codeChallengeMethod !== "S256") {
    return renderErrorPage(
      "缺少 PKCE S256 校验",
      "OAuth 2.1 要求必须提供 code_challenge 且 code_challenge_method=S256",
      400
    );
  }

  const client = await helpers.lookupClient(authReq.clientId);
  if (!client) {
    return renderErrorPage("未知客户端", `未找到客户端 ${authReq.clientId}`, 400);
  }

  const authReqId = randomHex(16);
  const stored: StoredAuthRequest = {
    authReq,
    clientName: client.clientName,
  };
  await env.OAUTH_KV.put(`auth_req:${authReqId}`, JSON.stringify(stored), {
    expirationTtl: AUTH_REQ_TTL_SEC,
  });

  const csrfToken = await createCsrfToken(env.OAUTH_KV, authReqId);
  const page = renderAuthorizePage({
    authReqId,
    csrfToken,
    clientId: authReq.clientId,
    clientName: client.clientName,
    redirectUri: authReq.redirectUri,
    scopes: authReq.scope,
    otpMode: resolveAuthOtpMode(env),
  });

  page.headers.append("Set-Cookie", buildCsrfCookie(csrfToken, request));
  return page;
}

export async function handleSendLocalOtp(request: Request, env: Env): Promise<Response> {
  const otpMode = resolveAuthOtpMode(env);
  if (otpMode !== "local_otp" && otpMode !== "both") {
    return new Response(
      JSON.stringify({ error: "当前服务端未启用本机终端验证码模式" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  let body: { auth_req_id?: string; csrf_token?: string };
  try {
    body = (await request.json()) as { auth_req_id?: string; csrf_token?: string };
  } catch {
    return new Response(JSON.stringify({ error: "无效请求格式" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const authReqId = body.auth_req_id || "";
  const formCsrf = body.csrf_token || "";
  const cookies = parseCookies(request.headers.get("Cookie"));
  const cookieCsrf = cookies["dc_csrf"] || null;

  const csrfValid = await verifyCsrfToken(
    env.OAUTH_KV,
    cookieCsrf,
    formCsrf,
    authReqId,
    false
  );
  if (!csrfValid) {
    return new Response(JSON.stringify({ error: "页面会话已过期，请刷新页面重试" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }

  const stored = await env.OAUTH_KV.get<StoredAuthRequest>(`auth_req:${authReqId}`, "json");
  if (!stored) {
    return new Response(JSON.stringify({ error: "授权请求已过期，请重新发起" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const otpRes = await createLocalOtp(env.OAUTH_KV, authReqId);
  if (!otpRes.ok) {
    return new Response(
      JSON.stringify({ error: `请求过于频繁，请 ${otpRes.retryAfterSec} 秒后再试` }),
      { status: 429, headers: { "Content-Type": "application/json" } }
    );
  }

  const doId = env.DEVICE_RELAY.idFromName("default");
  const stub = env.DEVICE_RELAY.get(doId);
  const pushResp = await stub.fetch("https://do.internal/internal/otp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      challengeId: authReqId,
      otp: otpRes.otp,
      clientName: stored.clientName || stored.authReq.clientId,
      clientId: stored.authReq.clientId,
      requesterIp: getClientIp(request),
      expiresInSec: 180,
    }),
  });

  if (!pushResp.ok) {
    return new Response(
      JSON.stringify({ error: "本机 Bridge 当前离线，无法接收终端验证码" }),
      { status: 503, headers: { "Content-Type": "application/json" } }
    );
  }

  return new Response(JSON.stringify({ ok: true, expiresInSec: 180 }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

export async function handleAuthorizePost(request: Request, env: Env): Promise<Response> {
  const helpers = env.OAUTH_PROVIDER;
  if (!helpers) {
    return renderErrorPage("服务配置错误", "OAuthProvider helpers 未初始化", 500);
  }

  const ip = getClientIp(request);
  const rateLimit = await checkAuthRateLimit(env.OAUTH_KV, ip);
  if (rateLimit.locked) {
    return renderErrorPage(
      "请求被暂时锁定",
      `连续验证失败次数过多，请在 ${rateLimit.retryAfterSec} 秒后重试。`,
      429
    );
  }

  const formData = await request.formData();
  const authReqId = String(formData.get("auth_req_id") || "");
  const formCsrf = String(formData.get("csrf_token") || "");
  const decision = String(formData.get("decision") || "approve");
  const password = String(formData.get("password") || "");
  const totpCode = String(formData.get("totp_code") || "");
  const localOtpCode = String(formData.get("local_otp_code") || "");

  const cookies = parseCookies(request.headers.get("Cookie"));
  const cookieCsrf = cookies["dc_csrf"] || null;

  const csrfValid = await verifyCsrfToken(
    env.OAUTH_KV,
    cookieCsrf,
    formCsrf,
    authReqId,
    true
  );
  if (!csrfValid) {
    return renderErrorPage("安全校验失败", "CSRF 令牌无效或已过期，请从客户端重新发起授权。", 403);
  }

  const stored = await env.OAUTH_KV.get<StoredAuthRequest>(`auth_req:${authReqId}`, "json");
  if (!stored) {
    return renderErrorPage("授权请求已过期", "授权会话已超时（5 分钟），请从客户端重新发起。", 400);
  }

  const { authReq, clientName } = stored;

  if (decision === "deny") {
    await env.OAUTH_KV.delete(`auth_req:${authReqId}`);
    const denyUrl = new URL(authReq.redirectUri);
    denyUrl.searchParams.set("error", "access_denied");
    denyUrl.searchParams.set("error_description", "The resource owner denied the request");
    if (authReq.state) {
      denyUrl.searchParams.set("state", authReq.state);
    }
    return Response.redirect(denyUrl.toString(), 302);
  }

  const otpMode = resolveAuthOtpMode(env);

  const rerenderWithFailure = async (msg: string, statusCode: number = 401): Promise<Response> => {
    await recordAuthFailure(env.OAUTH_KV, ip);
    const nextCsrf = await createCsrfToken(env.OAUTH_KV, authReqId);
    const resp = renderAuthorizePage({
      authReqId,
      csrfToken: nextCsrf,
      clientId: authReq.clientId,
      clientName,
      redirectUri: authReq.redirectUri,
      scopes: authReq.scope,
      otpMode,
      errorMessage: msg,
      statusCode,
    });
    resp.headers.append("Set-Cookie", buildCsrfCookie(nextCsrf, request));
    return resp;
  };

  if (!env.ADMIN_PASSWORD_HASH) {
    return renderErrorPage("服务端未配置", "缺少 ADMIN_PASSWORD_HASH Secret。", 500);
  }

  const passwordOk = await verifyPbkdf2Password(password, env.ADMIN_PASSWORD_HASH);
  if (!passwordOk) {
    return rerenderWithFailure("管理密码错误。");
  }

  if (otpMode === "totp" || otpMode === "both") {
    if (!env.TOTP_SECRET) {
      return renderErrorPage("服务端未配置", "已启用 TOTP 模式但缺少 TOTP_SECRET Secret。", 500);
    }
    const totpResult = await verifyTotpCode(env.TOTP_SECRET, totpCode, env.OAUTH_KV);
    if (!totpResult.valid) {
      return rerenderWithFailure(totpResult.reason || "TOTP 验证码无效。");
    }
  }

  if (otpMode === "local_otp" || otpMode === "both") {
    const localOtpResult = await verifyLocalOtp(env.OAUTH_KV, authReqId, localOtpCode);
    if (!localOtpResult.valid) {
      return rerenderWithFailure(localOtpResult.reason || "本机一次性验证码无效。");
    }
  }

  // All verification passed
  await Promise.all([
    clearAuthFailures(env.OAUTH_KV, ip),
    env.OAUTH_KV.delete(`auth_req:${authReqId}`),
  ]);

  const grantedScope = authReq.scope.length > 0 ? authReq.scope : ["mcp:tools"];
  const props: AuthProps = {
    userId: "owner",
    clientId: authReq.clientId,
    scope: grantedScope,
  };

  const { redirectTo } = await helpers.completeAuthorization({
    request: authReq,
    userId: "owner",
    metadata: {
      clientName: clientName || authReq.clientId,
      authorizedAt: new Date().toISOString(),
    },
    scope: grantedScope,
    props,
  });

  return Response.redirect(redirectTo, 302);
}

/**
 * RFC 7009 token revocation endpoint (/revoke).
 * Compatible with workers-oauth-provider v0.0.6 KV schema (`token:<user>:<grant>:<id>` and `grant:<user>:<grant>`).
 */
export async function handleRevoke(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "invalid_request" }), {
      status: 405,
      headers: { "Content-Type": "application/json" },
    });
  }

  let token = "";
  const contentType = request.headers.get("Content-Type") || "";
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const bodyText = await request.text();
    const params = new URLSearchParams(bodyText);
    token = params.get("token") || "";
  } else if (contentType.includes("application/json")) {
    const body = (await request.json().catch(() => ({}))) as { token?: string };
    token = body.token || "";
  }

  if (token) {
    const parts = token.split(":");
    if (parts.length === 3) {
      const [userId, grantId] = parts;
      const tokenId = await sha256Hex(token);
      const accessKey = `token:${userId}:${grantId}:${tokenId}`;
      const existingAccess = await env.OAUTH_KV.get(accessKey);
      if (existingAccess) {
        await env.OAUTH_KV.delete(accessKey);
      } else {
        const grantKey = `grant:${userId}:${grantId}`;
        const grant = await env.OAUTH_KV.get<{
          refreshTokenId?: string;
          previousRefreshTokenId?: string;
        }>(grantKey, "json");
        if (
          grant &&
          (grant.refreshTokenId === tokenId || grant.previousRefreshTokenId === tokenId)
        ) {
          // Revoke all access tokens under this grant and the grant itself
          const listed = await env.OAUTH_KV.list({ prefix: `token:${userId}:${grantId}:` });
          await Promise.all([
            ...listed.keys.map((k) => env.OAUTH_KV.delete(k.name)),
            env.OAUTH_KV.delete(grantKey),
          ]);
        }
      }
    }
  }

  // Per RFC 7009, always return 200 OK even if token was invalid/already revoked
  return new Response(null, { status: 200 });
}

export function rewriteUnauthorizedWithResourceMetadata(
  request: Request,
  env: Env,
  response: Response
): Response {
  if (response.status !== 401) {
    return response;
  }
  const origin = getPublicOrigin(request, env);
  const cloned = new Response(response.body, response);
  cloned.headers.set(
    "WWW-Authenticate",
    `Bearer realm="OAuth", resource_metadata="${origin}/.well-known/oauth-protected-resource", error="invalid_token"`
  );
  return cloned;
}
