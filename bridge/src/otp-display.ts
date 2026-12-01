export interface OtpChallengeView {
  otp: string;
  clientName: string;
  clientId: string;
  requesterIp: string;
  expiresInSec: number;
}

const INNER_WIDTH = 58;

export function displayOtpChallenge(challenge: OtpChallengeView): number {
  const lines = [
    "🔐 远端 OAuth 授权请求 - 本机一次性验证码",
    "",
    `客户端: ${challenge.clientName} (${challenge.clientId})`,
    `来源IP: ${challenge.requesterIp}`,
    `验证码: ${challenge.otp}   (有效期 ${challenge.expiresInSec} 秒，单次有效)`,
  ];
  const box = [
    "╔" + "═".repeat(INNER_WIDTH) + "╗",
    ...lines.map((line) => "║ " + pad(line, INNER_WIDTH - 2) + " ║"),
    "╚" + "═".repeat(INNER_WIDTH) + "╝",
  ];
  console.log("\n" + box.join("\n") + "\n");
  return Date.now();
}

function pad(text: string, width: number): string {
  const w = displayWidth(text);
  if (w >= width) return text;
  return text + " ".repeat(width - w);
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += isWide(ch) ? 2 : 1;
  return width;
}

function isWide(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0;
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp >= 0x1f000
  );
}
