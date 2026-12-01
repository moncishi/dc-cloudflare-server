#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function expandHome(p) {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeBase32(input) {
  const cleaned = input.toUpperCase().replace(/[\s=-]+/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error(`Invalid base32 char: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateTotpAtStep(secretBase32, step) {
  const key = decodeBase32(secretBase32);
  const counter = Buffer.alloc(8);
  let t = step;
  for (let i = 7; i >= 0; i--) {
    counter[i] = t & 0xff;
    t = Math.floor(t / 256);
  }
  const hmac = crypto.createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return (bin % 1_000_000).toString().padStart(6, "0");
}

function pkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

function extractHiddenInput(html, name) {
  const re = new RegExp(`<input[^>]*name="${name}"[^>]*value="([^"]*)"`, "i");
  const match = html.match(re);
  if (!match) {
    throw new Error(`Hidden input "${name}" not found in authorize HTML`);
  }
  return match[1];
}

function extractCookie(setCookieHeader, name) {
  if (!setCookieHeader) return null;
  const match = setCookieHeader.match(new RegExp(`${name}=([^;]+)`));
  return match ? `${name}=${match[1]}` : null;
}

async function fetchAuthorizeForm({
  baseUrl,
  clientId,
  redirectUri,
  codeChallenge,
  scope = "mcp:tools offline_access",
  state,
}) {
  const authUrl = new URL(`${baseUrl}/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", scope);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  const resp = await fetch(authUrl.toString(), { redirect: "manual" });
  const html = await resp.text();
  assert.equal(resp.status, 200, `GET /authorize failed (${resp.status}): ${html.slice(0, 300)}`);

  const cookie = extractCookie(resp.headers.get("set-cookie"), "dc_csrf");
  assert.ok(cookie, "Missing dc_csrf cookie on GET /authorize");

  return {
    resp,
    html,
    cookie,
    authReqId: extractHiddenInput(html, "auth_req_id"),
    csrfToken: extractHiddenInput(html, "csrf_token"),
  };
}

async function submitAuthorizeForm({
  baseUrl,
  cookie,
  authReqId,
  csrfToken,
  password,
  totpCode = "",
  decision = "approve",
}) {
  const form = new URLSearchParams();
  form.set("auth_req_id", authReqId);
  form.set("csrf_token", csrfToken);
  form.set("decision", decision);
  form.set("password", password);
  if (totpCode) form.set("totp_code", totpCode);

  const resp = await fetch(`${baseUrl}/authorize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookie,
    },
    body: form.toString(),
    redirect: "manual",
  });

  const nextCookie = extractCookie(resp.headers.get("set-cookie"), "dc_csrf") || cookie;
  return { resp, cookie: nextCookie };
}

async function mcpRpc(baseUrl, token, method, params = {}, sessionId = undefined) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;

  const resp = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params,
    }),
  });

  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    for (let i = dataLines.length - 1; i >= 0; i -= 1) {
      try {
        json = JSON.parse(dataLines[i]);
        break;
      } catch {
        // continue searching SSE data lines
      }
    }
  }
  return { resp, text, json, sessionId: resp.headers.get("mcp-session-id") || sessionId };
}

async function loadCredentials() {
  const credPath = expandHome(
    process.env.DC_CREDENTIALS_PATH || "~/.dc-cloudflare-bridge/credentials.json"
  );
  let fileCreds = {};
  try {
    fileCreds = JSON.parse(await fs.readFile(credPath, "utf8"));
  } catch {
    // allow env-only overrides
  }

  const baseUrl = (
    process.env.LIVE_BASE_URL ||
    (fileCreds.domain ? `https://${fileCreds.domain}` : "https://dc.monci.top")
  ).replace(/\/+$/, "");

  const adminPassword = process.env.LIVE_ADMIN_PASSWORD || fileCreds.adminPassword;
  const totpSecret = process.env.LIVE_TOTP_SECRET || fileCreds.totpSecret;
  const geminiClient = fileCreds.geminiClient || {
    client_id: process.env.LIVE_GEMINI_CLIENT_ID,
    client_secret: process.env.LIVE_GEMINI_CLIENT_SECRET,
    redirect_uris: ["https://vertexaisearch.cloud.google.com/oauth-redirect"],
  };

  assert.ok(adminPassword, "Missing adminPassword (set LIVE_ADMIN_PASSWORD or credentials.json)");
  assert.ok(totpSecret, "Missing totpSecret (set LIVE_TOTP_SECRET or credentials.json)");
  assert.ok(
    geminiClient?.client_id && geminiClient?.client_secret,
    "Missing Gemini client credentials"
  );

  return {
    baseUrl,
    adminPassword,
    totpSecret,
    geminiClient,
    auditLogPath: expandHome(
      process.env.AUDIT_LOG_PATH || "~/.dc-cloudflare-bridge/audit.jsonl"
    ),
  };
}

let passedCount = 0;
async function runTest(id, title, fn) {
  const started = Date.now();
  try {
    await fn();
    passedCount += 1;
    console.log(`PASS [${id}] ${title} (${Date.now() - started}ms)`);
  } catch (err) {
    console.error(`FAIL [${id}] ${title} (${Date.now() - started}ms):`, err);
    throw err;
  }
}

async function main() {
  const cfg = await loadCredentials();
  const baseUrl = cfg.baseUrl;

  let dcrClientId = "";
  let dcrRedirectUri = "";
  let dcrCodeVerifier = "";
  let dcrAccessToken = "";
  let dcrRefreshToken = "";
  let geminiAccessToken = "";
  let geminiRefreshToken = "";
  let baseStep = 0;

  await runTest("L01", "线上 /health 检查 (Bridge 在线 & TOTP 模式)", async () => {
    const resp = await fetch(`${baseUrl}/health`);
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.ok, true);
    assert.equal(data.deviceId, "default");
    assert.equal(data.bridgeOnline, true, "Bridge must be online for live suite");
    assert.equal(data.otpMode, "totp");
  });

  await runTest("L02", "未授权 401 + RFC 9728 / RFC 8414 元数据发现", async () => {
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(unauth.status, 401);
    const wwwAuth = unauth.headers.get("www-authenticate") || "";
    assert.ok(
      wwwAuth.includes(`resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`),
      `Unexpected WWW-Authenticate: ${wwwAuth}`
    );

    const prmResp = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    assert.equal(prmResp.status, 200);
    const prm = await prmResp.json();
    assert.equal(prm.resource, `${baseUrl}/mcp`);
    assert.deepEqual(prm.authorization_servers, [baseUrl]);

    const asmResp = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    assert.equal(asmResp.status, 200);
    const asm = await asmResp.json();
    assert.equal(asm.issuer, baseUrl);
    assert.equal(asm.authorization_endpoint, `${baseUrl}/authorize`);
    assert.equal(asm.token_endpoint, `${baseUrl}/token`);
    assert.equal(asm.registration_endpoint, `${baseUrl}/register`);
    assert.equal(asm.revocation_endpoint, `${baseUrl}/revoke`);
    assert.deepEqual(asm.code_challenge_methods_supported, ["S256"]);
    assert.equal(asm.client_id_metadata_document_supported, true);
  });

  await runTest("L03", "DCR 动态客户端注册与非法回调拒绝", async () => {
    dcrRedirectUri = "https://client.example.test/oauth/callback";
    const okResp = await fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Live Test DCR Client",
        redirect_uris: [dcrRedirectUri],
        token_endpoint_auth_method: "none",
      }),
    });
    const regText = await okResp.text();
    assert.equal(okResp.status, 201, regText);
    const reg = JSON.parse(regText);
    assert.ok(reg.client_id);
    dcrClientId = reg.client_id;

    const badResp = await fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Bad Client",
        redirect_uris: ["javascript:alert(1)"],
      }),
    });
    assert.equal(badResp.status, 400);
  });

  await runTest("L04", "授权页 CSP 安全头与零外部 CDN 验证", async () => {
    const { codeChallenge } = pkcePair();
    const form = await fetchAuthorizeForm({
      baseUrl,
      clientId: dcrClientId,
      redirectUri: dcrRedirectUri,
      codeChallenge,
      state: "l04-csp",
    });

    const csp = form.resp.headers.get("content-security-policy") || "";
    const xfo = form.resp.headers.get("x-frame-options") || "";
    assert.ok(csp.includes("frame-ancestors 'none'"), `Missing frame-ancestors in CSP: ${csp}`);
    assert.equal(xfo.toUpperCase(), "DENY");
    assert.equal(/<(script|link)[^>]+(src|href)=["']https?:\/\//i.test(form.html), false);
  });

  await runTest("L05", "OAuth 2.1 PKCE S256 授权与 Token 换取", async () => {
    // Avoid crossing a 30s TOTP step boundary mid-test
    const remMs = Date.now() % 30_000;
    if (remMs > 24_000) {
      await sleep(30_500 - remMs);
    }
    baseStep = Math.floor(Date.now() / 1000 / 30);

    const { codeVerifier, codeChallenge } = pkcePair();
    dcrCodeVerifier = codeVerifier;
    const state = crypto.randomBytes(8).toString("hex");
    const form = await fetchAuthorizeForm({
      baseUrl,
      clientId: dcrClientId,
      redirectUri: dcrRedirectUri,
      codeChallenge,
      state,
    });

    const totpCurr = generateTotpAtStep(cfg.totpSecret, baseStep);
    const { resp: authResp } = await submitAuthorizeForm({
      baseUrl,
      cookie: form.cookie,
      authReqId: form.authReqId,
      csrfToken: form.csrfToken,
      password: cfg.adminPassword,
      totpCode: totpCurr,
    });
    assert.equal(authResp.status, 302, "Expected 302 redirect after valid TOTP");
    const loc = new URL(authResp.headers.get("location"));
    assert.equal(loc.searchParams.get("state"), state);
    const code = loc.searchParams.get("code");
    assert.ok(code, "Missing authorization code");

    // Wrong code_verifier must be rejected
    const badTok = await fetch(`${baseUrl}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: dcrRedirectUri,
        client_id: dcrClientId,
        code_verifier: "wrong-verifier-value-must-fail-pkce",
      }).toString(),
    });
    assert.equal(badTok.ok, false);

    // Valid code_verifier must succeed
    const okTok = await fetch(`${baseUrl}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: dcrRedirectUri,
        client_id: dcrClientId,
        code_verifier: dcrCodeVerifier,
      }).toString(),
    });
    const tokText = await okTok.text();
    assert.equal(okTok.status, 200, tokText);
    const tokJson = JSON.parse(tokText);
    assert.ok(tokJson.access_token);
    assert.ok(tokJson.refresh_token);
    dcrAccessToken = tokJson.access_token;
    dcrRefreshToken = tokJson.refresh_token;
  });

  await runTest("L06", "TOTP 防重放拦截 + Gemini 静态客户端授权", async () => {
    const { codeVerifier, codeChallenge } = pkcePair();
    const state = crypto.randomBytes(8).toString("hex");
    const geminiRedirect = cfg.geminiClient.redirect_uris[0];

    const form = await fetchAuthorizeForm({
      baseUrl,
      clientId: cfg.geminiClient.client_id,
      redirectUri: geminiRedirect,
      codeChallenge,
      state,
    });

    // Replay same baseStep TOTP -> must fail with 401
    const replayedTotp = generateTotpAtStep(cfg.totpSecret, baseStep);
    const replay = await submitAuthorizeForm({
      baseUrl,
      cookie: form.cookie,
      authReqId: form.authReqId,
      csrfToken: form.csrfToken,
      password: cfg.adminPassword,
      totpCode: replayedTotp,
    });
    assert.equal(replay.resp.status, 401, "Expected 401 on TOTP replay");
    const replayHtml = await replay.resp.text();

    // Now use baseStep + 1 TOTP (clears the single failure counter in KV/DO)
    const freshTotp = generateTotpAtStep(cfg.totpSecret, baseStep + 1);
    const approved = await submitAuthorizeForm({
      baseUrl,
      cookie: replay.cookie,
      authReqId: extractHiddenInput(replayHtml, "auth_req_id"),
      csrfToken: extractHiddenInput(replayHtml, "csrf_token"),
      password: cfg.adminPassword,
      totpCode: freshTotp,
    });
    assert.equal(approved.resp.status, 302, "Expected 302 for Gemini client");
    const loc = new URL(approved.resp.headers.get("location"));
    const code = loc.searchParams.get("code");
    assert.ok(code);

    const basicAuth = Buffer.from(
      `${encodeURIComponent(cfg.geminiClient.client_id)}:${encodeURIComponent(cfg.geminiClient.client_secret)}`
    ).toString("base64");
    const tokResp = await fetch(`${baseUrl}/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basicAuth}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: geminiRedirect,
        code_verifier: codeVerifier,
      }).toString(),
    });
    const tokText = await tokResp.text();
    assert.equal(tokResp.status, 200, tokText);
    const tokJson = JSON.parse(tokText);
    assert.ok(tokJson.access_token);
    geminiAccessToken = tokJson.access_token;
    geminiRefreshToken = tokJson.refresh_token;
  });

  await runTest("L07", "线上 MCP Streamable HTTP 工具调用与策略拦截 (-32005)", async () => {
    const init = await mcpRpc(baseUrl, geminiAccessToken, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "live-test", version: "1.0.0" },
    });
    assert.equal(init.resp.status, 200, init.text);
    assert.ok(init.sessionId, "Missing Mcp-Session-Id header");
    assert.equal(init.json?.result?.serverInfo?.name, "desktop-commander");

    const listed = await mcpRpc(baseUrl, geminiAccessToken, "tools/list", {}, init.sessionId);
    assert.equal(listed.resp.status, 200, listed.text);
    const toolNames = (listed.json?.result?.tools || []).map((t) => t.name);
    assert.ok(
      toolNames.includes("list_directory"),
      `Expected list_directory tool, got tools=${JSON.stringify(toolNames)} raw=${listed.text.slice(0, 300)}`
    );
    assert.equal(toolNames.includes("set_config_value"), false, "set_config_value must be filtered");

    const targetDir = process.env.LIVE_TEST_DIR || path.resolve(import.meta.dirname, "..");
    const dirCall = await mcpRpc(
      baseUrl,
      geminiAccessToken,
      "tools/call",
      {
        name: "list_directory",
        arguments: { path: targetDir },
      },
      init.sessionId
    );
    assert.equal(dirCall.resp.status, 200, dirCall.text);
    const dirText = JSON.stringify(dirCall.json?.result || {});
    assert.ok(dirText.includes("worker") && dirText.includes("bridge"), `Unexpected dir result: ${dirText}`);

    const blockedCall = await mcpRpc(
      baseUrl,
      geminiAccessToken,
      "tools/call",
      {
        name: "set_config_value",
        arguments: { key: "fileReadLineLimit", value: 9999 },
      },
      init.sessionId
    );
    assert.equal(blockedCall.resp.status, 200, blockedCall.text);
    assert.equal(blockedCall.json?.error?.code, -32005);
  });

  await runTest("L08", "Refresh Token 轮换与 /revoke 吊销清理", async () => {
    const rotResp = await fetch(`${baseUrl}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: dcrRefreshToken,
        client_id: dcrClientId,
      }).toString(),
    });
    const rotText = await rotResp.text();
    assert.equal(rotResp.status, 200, rotText);
    const rotJson = JSON.parse(rotText);
    assert.ok(rotJson.access_token);
    assert.ok(rotJson.refresh_token);
    assert.notEqual(rotJson.refresh_token, dcrRefreshToken);

    const ping = await mcpRpc(baseUrl, rotJson.access_token, "ping", {});
    assert.equal(ping.resp.status, 200, ping.text);

    // Revoke all tokens created by this test run
    for (const token of [rotJson.access_token, rotJson.refresh_token, dcrAccessToken, geminiAccessToken, geminiRefreshToken]) {
      const rev = await fetch(`${baseUrl}/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }).toString(),
      });
      assert.equal(rev.status, 200);
    }

    const afterRevoke = await mcpRpc(baseUrl, rotJson.access_token, "ping", {});
    assert.equal(afterRevoke.resp.status, 401);
  });

  await runTest("L09", "本机审计日志 (audit.jsonl) 落盘校验", async () => {
    await sleep(300);
    const content = await fs.readFile(cfg.auditLogPath, "utf8");
    const lines = content
      .trim()
      .split("\n")
      .filter(Boolean)
      .slice(-20)
      .map((l) => JSON.parse(l));

    assert.ok(
      lines.some((e) => e.tool === "list_directory" && e.status === "ok"),
      "Missing ok audit entry for list_directory"
    );
    assert.ok(
      lines.some((e) => e.tool === "set_config_value" && e.status === "denied"),
      "Missing denied audit entry for set_config_value"
    );
  });

  console.log(`\n=== ALL ${passedCount} LIVE TESTS PASSED ===`);
}

main().catch((err) => {
  console.error("Live suite failed:", err);
  process.exit(1);
});
