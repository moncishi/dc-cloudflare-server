#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");
const WORKER_DIR = path.join(ROOT_DIR, "worker");
const WRANGLER_JS = path.join(WORKER_DIR, "node_modules", "wrangler", "bin", "wrangler.js");
const BRIDGE_ENTRY = path.join(ROOT_DIR, "bridge", "dist", "index.js");
const DC_ENTRY =
  process.env.DC_MCP_ENTRY ||
  path.resolve(ROOT_DIR, "..", "DesktopCommanderMCP", "dist", "index.js");

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to acquire free port")));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function encodeBase32(buf) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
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

function pbkdf2Hash(password, iterations = 100_000) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(password, salt, iterations, 32, "sha256");
  return `pbkdf2$${iterations}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function pkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

async function stopChild(child, name = "child") {
  if (!child || child.exitCode !== null || child.killed) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
  void name;
}

async function waitForHealth(baseUrl, predicate, timeoutMs = 25_000, label = "service") {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${baseUrl}/health`);
      if (resp.ok) {
        const data = await resp.json();
        if (!predicate || predicate(data)) return data;
      }
    } catch (err) {
      lastErr = err;
    }
    await sleep(200);
  }
  throw new Error(
    `Timed out waiting for ${label} at ${baseUrl}/health${lastErr ? `: ${lastErr.message}` : ""}`
  );
}

async function startWrangler({
  port,
  persistDir,
  tmpHome,
  deviceToken,
  adminPasswordHash,
  totpSecret,
  otpMode,
  staticClientsJson,
}) {
  const args = [
    "dev",
    "--local",
    "--ip",
    "127.0.0.1",
    "--port",
    String(port),
    "--persist-to",
    persistDir,
    "--var",
    `DEVICE_TOKEN:${deviceToken}`,
    "--var",
    `ADMIN_PASSWORD_HASH:${adminPasswordHash}`,
    "--var",
    `TOTP_SECRET:${totpSecret}`,
    "--var",
    `AUTH_OTP_MODE:${otpMode}`,
    "--var",
    `STATIC_CLIENTS_JSON:${staticClientsJson}`,
    "--var",
    `PUBLIC_ORIGIN:http://127.0.0.1:${port}`,
  ];

  const logs = [];
  const child = spawn(process.execPath, [WRANGLER_JS, ...args], {
    cwd: WORKER_DIR,
    env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout.on("data", (d) => logs.push(d.toString()));
  child.stderr.on("data", (d) => logs.push(d.toString()));

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForHealth(baseUrl, (d) => d?.ok === true, 30_000, `wrangler(${otpMode})`);
  } catch (err) {
    await stopChild(child, "wrangler");
    throw new Error(`${err.message}\n--- wrangler logs ---\n${logs.join("")}`);
  }

  return { child, baseUrl, logs };
}

async function startBridge({ wsUrl, deviceToken, auditLogPath, tmpHome, baseUrl }) {
  const logs = [];
  const child = spawn(process.execPath, [BRIDGE_ENTRY], {
    cwd: path.join(ROOT_DIR, "bridge"),
    env: {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      WORKER_WS_URL: wsUrl,
      DEVICE_TOKEN: deviceToken,
      DEVICE_ID: "default",
      DC_MCP_ENTRY: DC_ENTRY,
      DC_DISABLED_TOOLS: "set_config_value",
      DC_ALLOWED_TOOLS: "",
      AUDIT_LOG_PATH: auditLogPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout.on("data", (d) => logs.push(d.toString()));
  child.stderr.on("data", (d) => logs.push(d.toString()));

  try {
    await waitForHealth(baseUrl, (d) => d?.bridgeOnline === true, 25_000, "bridgeOnline");
  } catch (err) {
    await stopChild(child, "bridge");
    throw new Error(`${err.message}\n--- bridge logs ---\n${logs.join("")}`);
  }

  return { child, logs };
}

function extractHiddenInput(html, name) {
  const re = new RegExp(`name="${name}"\\s+value="([^"]+)"`);
  const m = html.match(re);
  return m ? m[1] : null;
}

function extractCsrfCookie(headers) {
  const setCookie = headers.get("set-cookie") || "";
  const m = setCookie.match(/dc_csrf=([^;]+)/);
  return m ? `dc_csrf=${m[1]}` : "";
}

async function getAuthorizeForm(baseUrl, params, ip) {
  const url = new URL(`${baseUrl}/authorize`);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }
  const resp = await fetch(url, {
    headers: { "CF-Connecting-IP": ip },
  });
  const html = await resp.text();
  assert.equal(resp.status, 200, `GET /authorize expected 200, got ${resp.status}: ${html}`);
  const authReqId = extractHiddenInput(html, "auth_req_id");
  const csrfToken = extractHiddenInput(html, "csrf_token");
  const cookie = extractCsrfCookie(resp.headers);
  assert(authReqId, "Missing auth_req_id in /authorize HTML");
  assert(csrfToken, "Missing csrf_token in /authorize HTML");
  assert(cookie, "Missing dc_csrf cookie in /authorize response");
  return { authReqId, csrfToken, cookie, html };
}

async function postAuthorizeForm(
  baseUrl,
  { authReqId, csrfToken, cookie, password, totpCode = "", localOtpCode = "", decision = "approve", ip }
) {
  const body = new URLSearchParams({
    auth_req_id: authReqId,
    csrf_token: csrfToken,
    decision,
    password,
    ...(totpCode ? { totp_code: totpCode } : {}),
    ...(localOtpCode ? { local_otp_code: localOtpCode } : {}),
  });

  const resp = await fetch(`${baseUrl}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookie,
      "CF-Connecting-IP": ip,
    },
    body: body.toString(),
  });

  const location = resp.headers.get("location");
  const html = resp.status >= 300 && resp.status < 400 ? "" : await resp.text();
  const nextCsrf = html ? extractHiddenInput(html, "csrf_token") : null;
  const nextCookie = extractCsrfCookie(resp.headers) || cookie;
  return { status: resp.status, location, html, nextCsrf, nextCookie };
}

async function callMcp(baseUrl, accessToken, payload, { sessionId, accept = "application/json, text/event-stream" } = {}) {
  const headers = {
    "Content-Type": "application/json",
    Accept: accept,
    Authorization: `Bearer ${accessToken}`,
  };
  if (sessionId) {
    headers["Mcp-Session-Id"] = sessionId;
  }
  const resp = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });

  const nextSessionId = resp.headers.get("mcp-session-id") || sessionId;
  const ct = resp.headers.get("content-type") || "";
  if (resp.status === 202 || resp.status === 204) {
    return { status: resp.status, sessionId: nextSessionId, data: null };
  }
  if (ct.includes("text/event-stream")) {
    const raw = await resp.text();
    const dataLines = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    assert(dataLines.length > 0, `Expected SSE data line, got: ${raw}`);
    const data = JSON.parse(dataLines[dataLines.length - 1]);
    return { status: resp.status, sessionId: nextSessionId, data, wasSse: true };
  }
  const data = await resp.json();
  return { status: resp.status, sessionId: nextSessionId, data, wasSse: false };
}

async function main() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "dc-e2e-"));
  const tmpHome = path.join(tmpDir, "home");
  const persistTotp = path.join(tmpDir, "persist-totp");
  const persistLocalOtp = path.join(tmpDir, "persist-local-otp");
  const auditLogPath = path.join(tmpDir, "audit.jsonl");
  const largeFile = path.join(tmpDir, "large-payload.txt");
  await fs.mkdir(tmpHome, { recursive: true });

  // Construct > 1 MiB UTF-8 file in 100 lines (under DesktopCommander's 1000-line read_file limit)
  const sampleChunk = "测试多字节UTF8载荷🚀ABC123-".repeat(420); // ~12.6 KB per line
  const lines = Array.from({ length: 100 }, (_, i) => `LINE_${String(i).padStart(3, "0")}:${sampleChunk}`);
  const largeContent = lines.join("\n");
  assert(Buffer.byteLength(largeContent, "utf8") > 1_100_000, "largeContent must exceed 1.1 MB");
  await fs.writeFile(largeFile, largeContent, "utf8");

  const deviceToken = crypto.randomBytes(32).toString("hex");
  const adminPassword = "E2E-Strong-Password-2026!";
  const adminPasswordHash = pbkdf2Hash(adminPassword);
  const totpSecret = encodeBase32(crypto.randomBytes(20));

  const geminiClientId = "gemini-e2e-app";
  const geminiClientSecret = crypto.randomBytes(24).toString("base64url");
  const geminiRedirect = "https://vertexaisearch.cloud.google.com/oauth-redirect";
  const staticClientsJson = JSON.stringify([
    {
      client_id: geminiClientId,
      client_secret_sha256: sha256Hex(geminiClientSecret),
      client_name: "Gemini E2E Connected App",
      redirect_uris: [geminiRedirect],
      token_endpoint_auth_method: "client_secret_basic",
    },
  ]);

  let wranglerTotp = null;
  let wranglerLocalOtp = null;
  let bridge = null;

  const results = [];
  async function runTest(id, name, fn) {
    const start = Date.now();
    try {
      await fn();
      const ms = Date.now() - start;
      results.push({ id, name, ok: true, ms });
      console.log(`PASS [${id}] ${name} (${ms}ms)`);
    } catch (err) {
      const ms = Date.now() - start;
      results.push({ id, name, ok: false, ms, err });
      console.error(`FAIL [${id}] ${name} (${ms}ms):`, err);
      throw err;
    }
  }

  try {
    const portTotp = await getFreePort();
    wranglerTotp = await startWrangler({
      port: portTotp,
      persistDir: persistTotp,
      tmpHome,
      deviceToken,
      adminPasswordHash,
      totpSecret,
      otpMode: "totp",
      staticClientsJson,
    });
    const baseUrl = wranglerTotp.baseUrl;

    bridge = await startBridge({
      wsUrl: `ws://127.0.0.1:${portTotp}/device/connect`,
      deviceToken,
      auditLogPath,
      tmpHome,
      baseUrl,
    });

    // T01: Unauthorized /mcp returns 401 + RFC 9728 WWW-Authenticate
    await runTest("T01", "未授权拦截 (401 + WWW-Authenticate)", async () => {
      const resp = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(resp.status, 401);
      const wwwAuth = resp.headers.get("www-authenticate") || "";
      assert(
        wwwAuth.includes(`resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`),
        `Unexpected WWW-Authenticate: ${wwwAuth}`
      );
    });

    // T02: Metadata discovery (RFC 9728 & RFC 8414)
    await runTest("T02", "RFC 9728 & RFC 8414 元数据发现", async () => {
      const prResp = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
      assert.equal(prResp.status, 200);
      const pr = await prResp.json();
      assert.equal(pr.resource, `${baseUrl}/mcp`);
      assert.deepEqual(pr.authorization_servers, [baseUrl]);

      const asResp = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
      assert.equal(asResp.status, 200);
      const asMeta = await asResp.json();
      assert.equal(asMeta.issuer, baseUrl);
      assert.equal(asMeta.authorization_endpoint, `${baseUrl}/authorize`);
      assert.equal(asMeta.token_endpoint, `${baseUrl}/token`);
      assert.equal(asMeta.registration_endpoint, `${baseUrl}/register`);
      assert.equal(asMeta.revocation_endpoint, `${baseUrl}/revoke`);
      assert(asMeta.code_challenge_methods_supported.includes("S256"));
      assert.equal(asMeta.client_id_metadata_document_supported, true);
    });

    // T03: DCR registration & invalid redirect rejection
    let dcrClientId = "";
    const dcrRedirect = "https://client.example.com/oauth/callback";
    await runTest("T03", "DCR 动态注册与非法回调拒绝", async () => {
      const okResp = await fetch(`${baseUrl}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "E2E Dynamic Client",
          redirect_uris: [dcrRedirect],
          token_endpoint_auth_method: "none",
        }),
      });
      assert.equal(okResp.status, 201);
      const okData = await okResp.json();
      assert(okData.client_id, "DCR must return client_id");
      dcrClientId = okData.client_id;

      for (const badUri of ["javascript:alert(1)", "https://*.evil.com/cb"]) {
        const badResp = await fetch(`${baseUrl}/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_name: "Bad Client",
            redirect_uris: [badUri],
          }),
        });
        assert.equal(badResp.status, 400, `Expected 400 for bad redirect_uri: ${badUri}`);
      }
    });

    // Ensure we aren't near the end of a 30s TOTP boundary so step-1, step, step+1 remain valid across T04/T05/T08
    if (Date.now() % 30_000 > 22_000) {
      await sleep(30_000 - (Date.now() % 30_000) + 300);
    }
    const baseStep = Math.floor(Date.now() / 1000 / 30);

    // T04: Static client compatibility (Gemini simulation) using baseStep - 1
    await runTest("T04", "静态客户端兼容 (模拟 Gemini 回调与 Basic Auth)", async () => {
      const { codeVerifier, codeChallenge } = pkcePair();
      const form = await getAuthorizeForm(
        baseUrl,
        {
          response_type: "code",
          client_id: geminiClientId,
          redirect_uri: geminiRedirect,
          scope: "mcp:tools offline_access",
          state: "gem-state-1",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
        },
        "198.51.100.40"
      );

      const totpCode = generateTotpAtStep(totpSecret, baseStep - 1);
      const res = await postAuthorizeForm(baseUrl, {
        ...form,
        password: adminPassword,
        totpCode,
        ip: "198.51.100.40",
      });
      assert.equal(res.status, 302, `Expected 302 redirect, got ${res.status}: ${res.html}`);
      const redirectUrl = new URL(res.location);
      assert.equal(redirectUrl.origin + redirectUrl.pathname, geminiRedirect);
      assert.equal(redirectUrl.searchParams.get("state"), "gem-state-1");
      const code = redirectUrl.searchParams.get("code");
      assert(code, "Missing authorization code");

      const basicAuth = Buffer.from(`${geminiClientId}:${geminiClientSecret}`).toString("base64");
      const tokenResp = await fetch(`${baseUrl}/token`, {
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
      assert.equal(tokenResp.status, 200, `Gemini token exchange failed: ${await tokenResp.clone().text()}`);
      const tokens = await tokenResp.json();
      assert(tokens.access_token, "Missing access_token");
      assert(tokens.refresh_token, "Missing refresh_token");
    });

    // T05: Wrong password / wrong TOTP / TOTP replay rejection (consumes baseStep)
    await runTest("T05", "密码校验、TOTP 校验与重放拦截", async () => {
      const ip = "198.51.100.51";
      const { codeChallenge } = pkcePair();
      const query = {
        response_type: "code",
        client_id: dcrClientId,
        redirect_uri: dcrRedirect,
        scope: "mcp:tools",
        state: "s5",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      };

      const form1 = await getAuthorizeForm(baseUrl, query, ip);
      const badPwd = await postAuthorizeForm(baseUrl, {
        ...form1,
        password: "WrongPassword!",
        totpCode: generateTotpAtStep(totpSecret, baseStep),
        ip,
      });
      assert.equal(badPwd.status, 401);

      const badTotp = await postAuthorizeForm(baseUrl, {
        authReqId: form1.authReqId,
        csrfToken: badPwd.nextCsrf,
        cookie: badPwd.nextCookie,
        password: adminPassword,
        totpCode: "000000",
        ip,
      });
      assert.equal(badTotp.status, 401);

      const usedCode = generateTotpAtStep(totpSecret, baseStep);
      const ok = await postAuthorizeForm(baseUrl, {
        authReqId: form1.authReqId,
        csrfToken: badTotp.nextCsrf,
        cookie: badTotp.nextCookie,
        password: adminPassword,
        totpCode: usedCode,
        ip,
      });
      assert.equal(ok.status, 302, "Valid TOTP should succeed");

      // Replay same TOTP code on a new /authorize request
      const form2 = await getAuthorizeForm(baseUrl, query, ip);
      const replay = await postAuthorizeForm(baseUrl, {
        ...form2,
        password: adminPassword,
        totpCode: usedCode,
        ip,
      });
      assert.equal(replay.status, 401, "Replayed TOTP code must be rejected");
      assert(replay.html.includes("已被使用"), "Expected replay error message");
    });

    // T06: 5 consecutive failures trigger 429 lockout
    await runTest("T06", "连续 5 次失败触发 429 锁定", async () => {
      const ip = "198.51.100.66";
      const { codeChallenge } = pkcePair();
      const form = await getAuthorizeForm(
        baseUrl,
        {
          response_type: "code",
          client_id: dcrClientId,
          redirect_uri: dcrRedirect,
          scope: "mcp:tools",
          state: "s6",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
        },
        ip
      );

      let csrfToken = form.csrfToken;
      let cookie = form.cookie;
      for (let i = 0; i < 5; i++) {
        const res = await postAuthorizeForm(baseUrl, {
          authReqId: form.authReqId,
          csrfToken,
          cookie,
          password: "WrongPassword!",
          totpCode: "123456",
          ip,
        });
        assert.equal(res.status, 401, `Failure ${i + 1} should return 401`);
        csrfToken = res.nextCsrf;
        cookie = res.nextCookie;
      }

      const lockedRes = await postAuthorizeForm(baseUrl, {
        authReqId: form.authReqId,
        csrfToken,
        cookie,
        password: adminPassword,
        totpCode: generateTotpAtStep(totpSecret, baseStep + 1),
        ip,
      });
      assert.equal(lockedRes.status, 429, "6th attempt must be locked with 429");
    });

    // T08: Full PKCE S256 flow (wrong code_verifier rejected, right one succeeds) using baseStep + 1
    let accessToken1 = "";
    let refreshToken1 = "";
    await runTest("T08", "OAuth 2.1 PKCE S256 全流程与错误 verifier 拦截", async () => {
      const ip = "198.51.100.88";
      const { codeVerifier, codeChallenge } = pkcePair();
      const form = await getAuthorizeForm(
        baseUrl,
        {
          response_type: "code",
          client_id: dcrClientId,
          redirect_uri: dcrRedirect,
          scope: "mcp:tools offline_access",
          state: "s8",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
        },
        ip
      );

      const authRes = await postAuthorizeForm(baseUrl, {
        ...form,
        password: adminPassword,
        totpCode: generateTotpAtStep(totpSecret, baseStep + 1),
        ip,
      });
      assert.equal(authRes.status, 302);
      const code = new URL(authRes.location).searchParams.get("code");
      assert(code, "Missing code");

      const badVerifierResp = await fetch(`${baseUrl}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: dcrRedirect,
          client_id: dcrClientId,
          code_verifier: "wrong-verifier-that-is-long-enough-to-pass-format-check-123456",
        }).toString(),
      });
      assert(badVerifierResp.status >= 400, "Wrong code_verifier must fail");

      const okTokenResp = await fetch(`${baseUrl}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: dcrRedirect,
          client_id: dcrClientId,
          code_verifier: codeVerifier,
        }).toString(),
      });
      assert.equal(okTokenResp.status, 200);
      const tokens = await okTokenResp.json();
      accessToken1 = tokens.access_token;
      refreshToken1 = tokens.refresh_token;
      assert(accessToken1 && refreshToken1, "Expected access_token and refresh_token");
    });

    // T09: MCP real tool calls + policy block + SSE response
    let mcpSessionId = "";
    await runTest("T09", "MCP Streamable HTTP 真实调用与策略拦截 (-32005)", async () => {
      const init = await callMcp(baseUrl, accessToken1, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "e2e-client", version: "1.0.0" },
        },
      });
      assert.equal(init.status, 200);
      assert(init.sessionId, "Expected Mcp-Session-Id");
      mcpSessionId = init.sessionId;
      assert.equal(init.data.result.serverInfo.name, "desktop-commander");

      const notif = await callMcp(
        baseUrl,
        accessToken1,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { sessionId: mcpSessionId }
      );
      assert.equal(notif.status, 202);

      const ping = await callMcp(
        baseUrl,
        accessToken1,
        { jsonrpc: "2.0", id: 2, method: "ping" },
        { sessionId: mcpSessionId }
      );
      assert.equal(ping.status, 200);
      assert.deepEqual(ping.data.result, {});

      const listed = await callMcp(
        baseUrl,
        accessToken1,
        { jsonrpc: "2.0", id: 3, method: "tools/list" },
        { sessionId: mcpSessionId, accept: "application/json" }
      );
      assert.equal(listed.status, 200);
      const tools = listed.data.result.tools;
      assert(Array.isArray(tools) && tools.length > 0, "Expected non-empty tools list");
      assert(tools.some((t) => t.name === "list_directory"));
      assert(
        !tools.some((t) => t.name === "set_config_value"),
        "set_config_value must be filtered out from tools/list"
      );

      const dirCall = await callMcp(
        baseUrl,
        accessToken1,
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "list_directory", arguments: { path: tmpDir } },
        },
        { sessionId: mcpSessionId, accept: "application/json, text/event-stream" }
      );
      assert.equal(dirCall.status, 200);
      assert.equal(dirCall.wasSse, true, "Expected SSE stream response when Accept includes text/event-stream");
      const dirText = JSON.stringify(dirCall.data.result);
      assert(dirText.includes("large-payload.txt"), `Expected large-payload.txt in dir listing: ${dirText}`);

      const deniedCall = await callMcp(
        baseUrl,
        accessToken1,
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "set_config_value", arguments: { key: "fileReadLineLimit", value: 999 } },
        },
        { sessionId: mcpSessionId }
      );
      assert.equal(deniedCall.status, 200);
      assert.equal(deniedCall.data.error?.code, -32005);
    });

    // T10: Refresh token rotation + /revoke
    let activeAccessToken = "";
    await runTest("T10", "Refresh Token 轮换与 /revoke 吊销", async () => {
      const r1Resp = await fetch(`${baseUrl}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken1,
          client_id: dcrClientId,
        }).toString(),
      });
      assert.equal(r1Resp.status, 200);
      const r1Data = await r1Resp.json();
      assert(r1Data.access_token && r1Data.refresh_token);

      // Rotate a second time so refreshToken1 is strictly invalidated
      const r2Resp = await fetch(`${baseUrl}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: r1Data.refresh_token,
          client_id: dcrClientId,
        }).toString(),
      });
      assert.equal(r2Resp.status, 200);
      const r2Data = await r2Resp.json();

      // Reusing refreshToken1 must fail
      const reuseOldResp = await fetch(`${baseUrl}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken1,
          client_id: dcrClientId,
        }).toString(),
      });
      assert(reuseOldResp.status >= 400, "Old refresh token must fail after rotation");

      // New access token works
      const pingOk = await callMcp(
        baseUrl,
        r2Data.access_token,
        { jsonrpc: "2.0", id: 10, method: "ping" },
        { sessionId: mcpSessionId }
      );
      assert.equal(pingOk.status, 200);

      // Revoke r2Data.access_token
      const revokeResp = await fetch(`${baseUrl}/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: r2Data.access_token }).toString(),
      });
      assert.equal(revokeResp.status, 200);

      const afterRevoke = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${r2Data.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" }),
      });
      assert.equal(afterRevoke.status, 401, "Revoked access token must return 401");

      // Keep a fresh token from r1Data.refresh_token? r1Data.refresh_token was rotated into r2Data.refresh_token,
      // so refresh once more from r2Data.refresh_token for T11/T12!
      const r3Resp = await fetch(`${baseUrl}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: r2Data.refresh_token,
          client_id: dcrClientId,
        }).toString(),
      });
      assert.equal(r3Resp.status, 200);
      activeAccessToken = (await r3Resp.json()).access_token;
    });

    // T11: > 1 MiB chunked transfer reassembly
    await runTest("T11", ">1 MiB 大载荷分片重组传输", async () => {
      const readRes = await callMcp(
        baseUrl,
        activeAccessToken,
        {
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: { name: "read_file", arguments: { path: largeFile } },
        },
        { sessionId: mcpSessionId }
      );
      assert.equal(readRes.status, 200);
      assert(!readRes.data.error, `read_file failed: ${JSON.stringify(readRes.data.error)}`);
      const text = readRes.data.result.content.map((c) => c.text || "").join("");
      assert(Buffer.byteLength(text, "utf8") > 1_048_576, "Returned payload must exceed 1 MiB");
      assert(text.includes("LINE_000:测试多字节UTF8载荷🚀"), "Missing start marker");
      assert(text.includes("LINE_099:测试多字节UTF8载荷🚀"), "Missing end marker");
    });

    // T12: 5s reconnect grace recovery + >5s fast fail (-32001) + audit.jsonl verification
    await runTest("T12", "5s 断线重连宽限、超 5s 快速失败 (-32001) 与审计日志", async () => {
      await stopChild(bridge.child, "bridge");
      await waitForHealth(baseUrl, (d) => d?.bridgeOnline === false, 5_000, "bridgeOffline");

      // Fire in-flight request while offline, then reconnect Bridge within 1.2s (< 5s grace)
      const inFlightPromise = callMcp(
        baseUrl,
        activeAccessToken,
        { jsonrpc: "2.0", id: 30, method: "tools/list" },
        { sessionId: mcpSessionId, accept: "application/json" }
      );
      await sleep(1200);
      bridge = await startBridge({
        wsUrl: `ws://127.0.0.1:${portTotp}/device/connect`,
        deviceToken,
        auditLogPath,
        tmpHome,
        baseUrl,
      });
      const recovered = await inFlightPromise;
      assert.equal(recovered.status, 200);
      assert(Array.isArray(recovered.data.result?.tools), "Expected recovered tools/list result");

      // Now stop bridge and do NOT restart: expect -32001 shortly after 5s grace window
      await stopChild(bridge.child, "bridge");
      bridge = null;
      await waitForHealth(baseUrl, (d) => d?.bridgeOnline === false, 5_000, "bridgeOffline2");

      const t0 = Date.now();
      const offlineResp = await callMcp(
        baseUrl,
        activeAccessToken,
        { jsonrpc: "2.0", id: 31, method: "tools/list" },
        { sessionId: mcpSessionId, accept: "application/json" }
      );
      const elapsed = Date.now() - t0;
      assert.equal(offlineResp.data.error?.code, -32001, `Expected -32001, got ${JSON.stringify(offlineResp.data)}`);
      assert(elapsed >= 4500 && elapsed < 10_000, `Expected ~5s grace fail, took ${elapsed}ms`);

      // Verify audit.jsonl
      const auditRaw = await fs.readFile(auditLogPath, "utf8");
      const entries = auditRaw
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));
      assert(entries.some((e) => e.tool === "list_directory" && e.status === "ok"));
      assert(entries.some((e) => e.tool === "read_file" && e.status === "ok" && e.resultBytes > 1_000_000));
      assert(entries.some((e) => e.tool === "set_config_value" && e.status === "denied"));
      for (const e of entries) {
        assert(e.ts && e.reqId && typeof e.durationMs === "number");
      }
    });

    await stopChild(wranglerTotp.child, "wranglerTotp");
    wranglerTotp = null;

    // Phase B: T07 Local OTP mode on isolated port
    await runTest("T07", "Local OTP 本机终端验证码全流程", async () => {
      const portLocalOtp = await getFreePort();
      wranglerLocalOtp = await startWrangler({
        port: portLocalOtp,
        persistDir: persistLocalOtp,
        tmpHome,
        deviceToken,
        adminPasswordHash,
        totpSecret,
        otpMode: "local_otp",
        staticClientsJson,
      });
      const localUrl = wranglerLocalOtp.baseUrl;

      bridge = await startBridge({
        wsUrl: `ws://127.0.0.1:${portLocalOtp}/device/connect`,
        deviceToken,
        auditLogPath,
        tmpHome,
        baseUrl: localUrl,
      });

      const localRedirect = "http://localhost:6274/oauth/callback";
      const regResp = await fetch(`${localUrl}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Local OTP Client",
          redirect_uris: [localRedirect],
          token_endpoint_auth_method: "none",
        }),
      });
      assert.equal(regResp.status, 201);
      const { client_id: clientId } = await regResp.json();

      const { codeVerifier, codeChallenge } = pkcePair();
      const ip = "198.51.100.77";
      const form = await getAuthorizeForm(
        localUrl,
        {
          response_type: "code",
          client_id: clientId,
          redirect_uri: localRedirect,
          scope: "mcp:tools",
          state: "s7",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
        },
        ip
      );

      const sendResp = await fetch(`${localUrl}/authorize/send-local-otp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: form.cookie,
          "CF-Connecting-IP": ip,
        },
        body: JSON.stringify({
          auth_req_id: form.authReqId,
          csrf_token: form.csrfToken,
        }),
      });
      assert.equal(sendResp.status, 200, `send-local-otp failed: ${await sendResp.clone().text()}`);

      // Wait briefly for bridge stdout to print the 6-digit OTP
      let otpCode = null;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const joined = bridge.logs.join("");
        const m = joined.match(/验证码:\s*(\d{6})/);
        if (m) {
          otpCode = m[1];
          break;
        }
        await sleep(100);
      }
      assert(otpCode, `Bridge stdout did not print 6-digit OTP:\n${bridge.logs.join("")}`);

      // Wrong local OTP rejected
      const wrongOtp = otpCode === "000000" ? "111111" : "000000";
      const badRes = await postAuthorizeForm(localUrl, {
        ...form,
        password: adminPassword,
        localOtpCode: wrongOtp,
        ip,
      });
      assert.equal(badRes.status, 401);

      // Correct local OTP succeeds
      const okRes = await postAuthorizeForm(localUrl, {
        authReqId: form.authReqId,
        csrfToken: badRes.nextCsrf,
        cookie: badRes.nextCookie,
        password: adminPassword,
        localOtpCode: otpCode,
        ip,
      });
      assert.equal(okRes.status, 302, `Expected 302 after valid local OTP, got ${okRes.status}: ${okRes.html}`);
      const code = new URL(okRes.location).searchParams.get("code");
      assert(code, "Missing code after local OTP");

      const tokResp = await fetch(`${localUrl}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: localRedirect,
          client_id: clientId,
          code_verifier: codeVerifier,
        }).toString(),
      });
      assert.equal(tokResp.status, 200);
      const tokData = await tokResp.json();
      assert(tokData.access_token, "Expected access_token in local_otp flow");
    });

    console.log(`\n=== ALL ${results.length} E2E TESTS PASSED ===`);
  } finally {
    await stopChild(bridge?.child, "bridge");
    await stopChild(wranglerTotp?.child, "wranglerTotp");
    await stopChild(wranglerLocalOtp?.child, "wranglerLocalOtp");
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("E2E suite failed:", err);
  process.exit(1);
});
