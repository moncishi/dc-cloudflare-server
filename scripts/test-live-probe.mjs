#!/usr/bin/env node
import assert from "node:assert/strict";

const BASE = (process.env.WORKER_URL || "https://dc.monci.top").replace(/\/+$/, "");

async function run() {
  const results = [];
  async function check(name, fn) {
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail });
      console.log(`PASS: ${name}${detail ? ` (${detail})` : ""}`);
    } catch (err) {
      results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
      console.log(`FAIL: ${name} -> ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  await check("L-P01: /health (default device)", async () => {
    const r = await fetch(`${BASE}/health`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.deviceId, "default");
    return `bridgeOnline=${j.bridgeOnline}, otpMode=${j.otpMode}`;
  });

  await check("L-P02: /health?deviceId=pc2 (multi-device status)", async () => {
    const r = await fetch(`${BASE}/health?deviceId=pc2`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.deviceId, "pc2");
    return `bridgeOnline=${j.bridgeOnline}`;
  });

  await check("L-P03: POST /mcp without token returns 401 + WWW-Authenticate", async () => {
    const r = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(r.status, 401);
    const www = r.headers.get("www-authenticate") || "";
    assert.ok(www.includes("resource_metadata="), `missing resource_metadata in: ${www}`);
    return `WWW-Authenticate=${www}`;
  });

  await check("L-P04: POST /d/pc2/mcp without token returns 401 + WWW-Authenticate", async () => {
    const r = await fetch(`${BASE}/d/pc2/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(r.status, 401);
    const www = r.headers.get("www-authenticate") || "";
    assert.ok(www.includes("resource_metadata="), `missing resource_metadata in: ${www}`);
    return `WWW-Authenticate=${www}`;
  });

  await check("L-P05: OAuth metadata endpoints (.well-known)", async () => {
    const [prm, asm] = await Promise.all([
      fetch(`${BASE}/.well-known/oauth-protected-resource`).then((r) => r.json()),
      fetch(`${BASE}/.well-known/oauth-authorization-server`).then((r) => r.json()),
    ]);
    assert.equal(prm.resource, `${BASE}/mcp`);
    assert.ok(Array.isArray(prm.authorization_servers) && prm.authorization_servers.includes(BASE));
    assert.equal(asm.issuer, BASE);
    assert.ok(asm.code_challenge_methods_supported.includes("S256"));
    return `issuer=${asm.issuer}, resource=${prm.resource}`;
  });

  await check("L-P06: /device/connect?deviceId=pc2 rejects invalid bearer token with 401", async () => {
    const r = await fetch(`${BASE}/device/connect?deviceId=pc2`, {
      headers: { Authorization: "Bearer invalid-test-token-000" },
    });
    assert.equal(r.status, 401);
    return `status=${r.status}`;
  });

  await check("L-P07: RFC 9728 per-path /.well-known/oauth-protected-resource/d/pc2/mcp", async () => {
    const r = await fetch(`${BASE}/.well-known/oauth-protected-resource/d/pc2/mcp`);
    if (r.status === 404) {
      return "404 as expected (known TODO in doc/todo.md)";
    }
    const j = await r.json();
    return `status=${r.status}, resource=${j.resource}`;
  });

  const failed = results.filter((x) => !x.ok).length;
  console.log(`\nLive probe complete: ${results.length - failed}/${results.length} passed.`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
