import type { AuthOtpMode, Env } from "./types.js";

const encoder = new TextEncoder();

export const AUTH_LOCKOUT_THRESHOLD = 5;
export const AUTH_LOCKOUT_WINDOW_SEC = 900; // 15 minutes
export const DCR_RATE_LIMIT_MAX = 20;
export const DCR_RATE_LIMIT_WINDOW_SEC = 3600; // 1 hour
export const CSRF_TTL_SEC = 300; // 5 minutes
export const LOCAL_OTP_TTL_SEC = 180; // 3 minutes
export const LOCAL_OTP_RESEND_COOLDOWN_SEC = 30;
export const LOCAL_OTP_MAX_ATTEMPTS = 5;
export const TOTP_REPLAY_TTL_SEC = 90;

export function resolveAuthOtpMode(env: Env): AuthOtpMode {
  const raw = (env.AUTH_OTP_MODE || "totp").trim().toLowerCase();
  if (raw === "totp" || raw === "local_otp" || raw === "both" || raw === "none") {
    return raw;
  }
  return "totp";
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function constantTimeEqualString(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) {
    // Still run a dummy loop of bBytes.length to minimize length timing leak
    let diff = 1;
    for (let i = 0; i < bBytes.length; i++) {
      diff |= bBytes[i] ^ bBytes[i];
    }
    return diff === 0 && false;
  }
  return constantTimeEqual(aBytes, bBytes);
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  const bytes = new Uint8Array(digest);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomHex(byteLength: number = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashPbkdf2Password(
  password: string,
  iterations: number = 100_000
): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256
  );
  return `pbkdf2$${iterations}$${toBase64(salt)}$${toBase64(new Uint8Array(bits))}`;
}

export async function verifyPbkdf2Password(
  password: string,
  storedHash: string
): Promise<boolean> {
  if (!password || !storedHash) return false;
  const parts = storedHash.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") {
    return false;
  }
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 1_000_000) {
    return false;
  }

  let salt: Uint8Array<ArrayBuffer>;
  let expected: Uint8Array<ArrayBuffer>;
  try {
    salt = fromBase64(parts[2]);
    expected = fromBase64(parts[3]);
  } catch {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    expected.length * 8
  );
  return constantTimeEqual(new Uint8Array(derived), expected);
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function decodeBase32(input: string): Uint8Array<ArrayBuffer> {
  const cleaned = input.toUpperCase().replace(/[\s=-]+/g, "");
  if (!cleaned) {
    throw new Error("Empty Base32 secret");
  }
  let bits = 0;
  let value = 0;
  const output: number[] = [];

  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) {
      throw new Error(`Invalid Base32 character: ${cleaned[i]}`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(output);
}

export async function generateTotpAtStep(
  secretBytes: Uint8Array<ArrayBuffer>,
  timeStep: number
): Promise<string> {
  const counter = new Uint8Array(8);
  let t = timeStep;
  for (let i = 7; i >= 0; i--) {
    counter[i] = t & 0xff;
    t = Math.floor(t / 256);
  }

  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, counter));
  const offset = sig[sig.length - 1] & 0x0f;
  const binary =
    ((sig[offset] & 0x7f) << 24) |
    ((sig[offset + 1] & 0xff) << 16) |
    ((sig[offset + 2] & 0xff) << 8) |
    (sig[offset + 3] & 0xff);
  return (binary % 1_000_000).toString().padStart(6, "0");
}

export async function verifyTotpCode(
  secretBase32: string,
  code: string,
  kv: KVNamespace,
  nowMs: number = Date.now()
): Promise<{ valid: boolean; reason?: string }> {
  const normalized = code.trim();
  if (!/^\d{6}$/.test(normalized)) {
    return { valid: false, reason: "TOTP 验证码必须为 6 位数字" };
  }

  let secretBytes: Uint8Array<ArrayBuffer>;
  try {
    secretBytes = decodeBase32(secretBase32);
  } catch {
    return { valid: false, reason: "服务端 TOTP_SECRET 配置无效" };
  }

  const currentStep = Math.floor(nowMs / 1000 / 30);
  let matchedStep: number | null = null;

  for (const delta of [-1, 0, 1]) {
    const step = currentStep + delta;
    const expected = await generateTotpAtStep(secretBytes, step);
    if (constantTimeEqualString(normalized, expected)) {
      matchedStep = step;
      break;
    }
  }

  if (matchedStep === null) {
    return { valid: false, reason: "TOTP 动态验证码错误或已过期" };
  }

  const replayKey = `totp:used:${matchedStep}`;
  const alreadyUsed = await kv.get(replayKey);
  if (alreadyUsed) {
    return { valid: false, reason: "该 TOTP 验证码已被使用，请等待下一周期新码" };
  }

  await kv.put(replayKey, "1", { expirationTtl: TOTP_REPLAY_TTL_SEC });
  return { valid: true };
}

interface LocalOtpRecord {
  codeHash: string;
  attempts: number;
  maxAttempts: number;
  sentAt: number;
}

function generateSixDigitOtp(): string {
  // Rejection sampling to avoid modulo bias
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  let val: number;
  do {
    crypto.getRandomValues(buf);
    val = buf[0];
  } while (val >= limit);
  return (val % 1_000_000).toString().padStart(6, "0");
}

export async function createLocalOtp(
  kv: KVNamespace,
  authReqId: string,
  nowMs: number = Date.now()
): Promise<{ ok: true; otp: string } | { ok: false; retryAfterSec: number }> {
  const key = `local_otp:${authReqId}`;
  const existing = await kv.get<LocalOtpRecord>(key, "json");
  if (existing) {
    const elapsedSec = Math.floor((nowMs - existing.sentAt) / 1000);
    if (elapsedSec < LOCAL_OTP_RESEND_COOLDOWN_SEC) {
      return {
        ok: false,
        retryAfterSec: LOCAL_OTP_RESEND_COOLDOWN_SEC - elapsedSec,
      };
    }
  }

  const otp = generateSixDigitOtp();
  const codeHash = await sha256Hex(`${otp}:${authReqId}`);
  const record: LocalOtpRecord = {
    codeHash,
    attempts: 0,
    maxAttempts: LOCAL_OTP_MAX_ATTEMPTS,
    sentAt: nowMs,
  };
  await kv.put(key, JSON.stringify(record), { expirationTtl: LOCAL_OTP_TTL_SEC });
  return { ok: true, otp };
}

export async function verifyLocalOtp(
  kv: KVNamespace,
  authReqId: string,
  code: string
): Promise<{ valid: boolean; reason?: string }> {
  const normalized = code.trim();
  if (!/^\d{6}$/.test(normalized)) {
    return { valid: false, reason: "本机验证码必须为 6 位数字" };
  }

  const key = `local_otp:${authReqId}`;
  const record = await kv.get<LocalOtpRecord>(key, "json");
  if (!record) {
    return { valid: false, reason: "本机验证码不存在或已过期，请重新发送" };
  }

  const providedHash = await sha256Hex(`${normalized}:${authReqId}`);
  if (!constantTimeEqualString(providedHash, record.codeHash)) {
    const nextAttempts = record.attempts + 1;
    if (nextAttempts >= record.maxAttempts) {
      await kv.delete(key);
      return { valid: false, reason: "本机验证码错误次数过多，已失效请重新发送" };
    }
    await kv.put(
      key,
      JSON.stringify({ ...record, attempts: nextAttempts }),
      { expirationTtl: LOCAL_OTP_TTL_SEC }
    );
    return { valid: false, reason: "本机一次性验证码错误" };
  }

  await kv.delete(key);
  return { valid: true };
}

interface CsrfRecord {
  authReqId: string;
}

export async function createCsrfToken(
  kv: KVNamespace,
  authReqId: string
): Promise<string> {
  const token = randomHex(24);
  await kv.put(`csrf:${token}`, JSON.stringify({ authReqId } satisfies CsrfRecord), {
    expirationTtl: CSRF_TTL_SEC,
  });
  return token;
}

export async function verifyCsrfToken(
  kv: KVNamespace,
  cookieToken: string | null,
  formToken: string | null,
  authReqId: string,
  consume: boolean
): Promise<boolean> {
  if (!cookieToken || !formToken || !authReqId) {
    return false;
  }
  if (!constantTimeEqualString(cookieToken, formToken)) {
    return false;
  }
  const key = `csrf:${formToken}`;
  const record = await kv.get<CsrfRecord>(key, "json");
  if (!record || !constantTimeEqualString(record.authReqId, authReqId)) {
    return false;
  }
  if (consume) {
    await kv.delete(key);
  }
  return true;
}

interface RateLimitRecord {
  count: number;
  resetAt: number;
}

export async function checkAuthRateLimit(
  kv: KVNamespace,
  ip: string,
  nowMs: number = Date.now()
): Promise<{ locked: boolean; retryAfterSec?: number }> {
  const ipKey = `ratelimit:auth:ip:${ip}`;
  const globalKey = "ratelimit:auth:global";

  const [ipRec, globalRec] = await Promise.all([
    kv.get<RateLimitRecord>(ipKey, "json"),
    kv.get<RateLimitRecord>(globalKey, "json"),
  ]);

  if (ipRec && ipRec.count >= AUTH_LOCKOUT_THRESHOLD && ipRec.resetAt > nowMs) {
    return {
      locked: true,
      retryAfterSec: Math.max(1, Math.ceil((ipRec.resetAt - nowMs) / 1000)),
    };
  }

  // Global guard threshold is 3x per-IP threshold to protect against distributed brute-force
  if (
    globalRec &&
    globalRec.count >= AUTH_LOCKOUT_THRESHOLD * 3 &&
    globalRec.resetAt > nowMs
  ) {
    return {
      locked: true,
      retryAfterSec: Math.max(1, Math.ceil((globalRec.resetAt - nowMs) / 1000)),
    };
  }

  return { locked: false };
}

export async function recordAuthFailure(
  kv: KVNamespace,
  ip: string,
  nowMs: number = Date.now()
): Promise<void> {
  const resetAt = nowMs + AUTH_LOCKOUT_WINDOW_SEC * 1000;
  const bump = async (key: string) => {
    const existing = await kv.get<RateLimitRecord>(key, "json");
    const next: RateLimitRecord =
      existing && existing.resetAt > nowMs
        ? { count: existing.count + 1, resetAt: existing.resetAt }
        : { count: 1, resetAt };
    const ttl = Math.max(60, Math.ceil((next.resetAt - nowMs) / 1000));
    await kv.put(key, JSON.stringify(next), { expirationTtl: ttl });
  };

  await Promise.all([
    bump(`ratelimit:auth:ip:${ip}`),
    bump("ratelimit:auth:global"),
  ]);
}

export async function clearAuthFailures(kv: KVNamespace, ip: string): Promise<void> {
  await kv.delete(`ratelimit:auth:ip:${ip}`);
}

export async function checkDcrRateLimit(
  kv: KVNamespace,
  ip: string,
  nowMs: number = Date.now()
): Promise<boolean> {
  const key = `ratelimit:dcr:ip:${ip}`;
  const existing = await kv.get<RateLimitRecord>(key, "json");
  if (existing && existing.resetAt > nowMs && existing.count >= DCR_RATE_LIMIT_MAX) {
    return false;
  }
  const resetAt =
    existing && existing.resetAt > nowMs
      ? existing.resetAt
      : nowMs + DCR_RATE_LIMIT_WINDOW_SEC * 1000;
  const count = existing && existing.resetAt > nowMs ? existing.count + 1 : 1;
  const ttl = Math.max(60, Math.ceil((resetAt - nowMs) / 1000));
  await kv.put(key, JSON.stringify({ count, resetAt }), { expirationTtl: ttl });
  return true;
}

export function validateRedirectUri(uri: string): boolean {
  if (!uri || typeof uri !== "string" || uri.includes("*")) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }

  if (parsed.protocol === "https:") {
    return Boolean(parsed.hostname);
  }

  if (parsed.protocol === "http:") {
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  }

  return false;
}
