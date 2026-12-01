#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const PBKDF2_ITERATIONS = 100_000;
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const DEFAULT_REDIRECT = "https://vertexaisearch.cloud.google.com/oauth-redirect";

const rl = input.isTTY ? readline.createInterface({ input, output }) : null;
let pipedLines = null;

function base32(buf) {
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

function pbkdf2Hash(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, 32, "sha256");
  return `pbkdf2$${PBKDF2_ITERATIONS}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

async function readAllLines() {
  let data = "";
  for await (const chunk of input) data += chunk;
  return data.split(/\r?\n/);
}

async function ask(promptText) {
  if (pipedLines) {
    output.write(promptText);
    return pipedLines.shift() ?? "";
  }
  return rl.question(promptText);
}

function readHidden(promptText) {
  return new Promise((resolve) => {
    output.write(promptText);
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    let value = "";
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          cleanup();
          output.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          cleanup();
          output.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
        } else if (ch >= " ") {
          value += ch;
        }
      }
    };
    const cleanup = () => {
      input.setRawMode(false);
      input.pause();
      input.off("data", onData);
    };
    input.on("data", onData);
  });
}

async function askHidden(promptText) {
  if (pipedLines) return ask(promptText);
  return readHidden(promptText);
}

function section(title) {
  output.write(`\n${"=".repeat(64)}\n${title}\n${"=".repeat(64)}\n`);
}

async function main() {
  if (!input.isTTY) pipedLines = await readAllLines();

  section("1. DEVICE_TOKEN (Bridge -> Worker WebSocket 鉴权)");
  const deviceToken = crypto.randomBytes(32).toString("hex");
  output.write(`DEVICE_TOKEN=${deviceToken}\n`);

  section("2. 管理密码 PBKDF2 哈希 (ADMIN_PASSWORD_HASH)");
  const password = await askHidden("请输入管理密码（不回显）: ");
  if (password.length < 10) {
    console.error("密码太短（至少 10 个字符），已中止。");
    process.exit(1);
  }
  const confirm = await askHidden("请再次输入确认: ");
  if (password !== confirm) {
    console.error("两次输入不一致，已中止。");
    process.exit(1);
  }
  const adminHash = pbkdf2Hash(password);
  output.write(`ADMIN_PASSWORD_HASH=${adminHash}\n`);

  section("3. TOTP 密钥 (TOTP_SECRET)");
  const totpSecret = base32(crypto.randomBytes(20));
  const issuer = "DC-Cloudflare";
  const account = "admin";
  const otpauth = `otpauth://totp/${encodeURIComponent("DesktopCommander")}:${account}?secret=${totpSecret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
  output.write(`TOTP_SECRET=${totpSecret}\n`);
  output.write(`otpauth URI: ${otpauth}\n`);
  output.write("（请把上面的 secret 手动录入手机 Authenticator 应用）\n");

  section("4. 静态客户端 (STATIC_CLIENTS_JSON，可选)");
  const clientId = (await ask("静态客户端 ID（直接回车跳过）: ")).trim();
  let staticClients = "[]";
  let clientSecretPlain = null;
  if (clientId) {
    const clientSecret = crypto.randomBytes(32).toString("base64url");
    clientSecretPlain = clientSecret;
    const record = [
      {
        client_id: clientId,
        client_secret_sha256: crypto.createHash("sha256").update(clientSecret).digest("hex"),
        client_name: clientId,
        redirect_uris: [DEFAULT_REDIRECT],
        token_endpoint_auth_method: "client_secret_basic",
      },
    ];
    staticClients = JSON.stringify(record);
    output.write(`STATIC_CLIENTS_JSON=${staticClients}\n`);
    output.write(`\n客户端明文 client_secret（仅显示一次，请立即保存）: ${clientSecret}\n`);
  } else {
    output.write("skipped\n");
  }

  section("5. Worker Secrets 写入命令");
  output.write(
    [
      `cd worker`,
      `npx wrangler secret put DEVICE_TOKEN`,
      `npx wrangler secret put ADMIN_PASSWORD_HASH`,
      `npx wrangler secret put TOTP_SECRET`,
      staticClients !== "[]" ? `npx wrangler secret put STATIC_CLIENTS_JSON` : `# STATIC_CLIENTS_JSON: 未生成，可跳过`,
      ``,
      `提示: wrangler secret put 会交互式读取值，粘贴上面生成的对应字符串。`,
    ].join("\n") + "\n",
  );

  const siblingDc = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    "DesktopCommanderMCP",
    "dist",
    "index.js",
  );
  const defaultEntry = fs.existsSync(siblingDc)
    ? siblingDc
    : "npx:@wonderwhy-er/desktop-commander";

  section("6. bridge/.env 模板（保存为 bridge/.env；Linux 执行 chmod 600，Windows 建议用 icacls 仅授权当前用户）");
  output.write(
    [
      `WORKER_WS_URL=wss://<your-domain>/device/connect`,
      `DEVICE_TOKEN=${deviceToken}`,
      `DEVICE_ID=default`,
      `DC_MCP_ENTRY=${defaultEntry}`,
      `DC_DISABLED_TOOLS=set_config_value`,
      `DC_ALLOWED_TOOLS=`,
      `AUDIT_LOG_PATH=~/.dc-cloudflare-bridge/audit.jsonl`,
    ].join("\n") + "\n",
  );

  if (clientSecretPlain) {
    output.write(`\n提醒: 静态客户端明文 secret 只在此刻显示，若遗失请重新生成。\n`);
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => rl?.close());
