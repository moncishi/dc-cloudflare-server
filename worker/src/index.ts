import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { constantTimeEqualString, resolveAuthOtpMode } from "./auth-verify.js";
import { handleMcpRequest } from "./mcp-handler.js";
import {
  SUPPORTED_SCOPES,
  ensureCimdClientCached,
  ensureStaticClientsSynced,
  guardClientRegistration,
  handleAuthServerMetadata,
  handleAuthorizeGet,
  handleAuthorizePost,
  handleProtectedResourceMetadata,
  handleRevoke,
  handleSendLocalOtp,
  rewriteUnauthorizedWithResourceMetadata,
} from "./oauth.js";
import { DeviceRelayDO } from "./relay-do.js";
import { OAuthStoreDO, createDurableObjectKvAdapter } from "./oauth-store-do.js";
import type { Env } from "./types.js";

export { DeviceRelayDO, OAuthStoreDO };

function resolveEnv(rawEnv: Env): Env {
  if (rawEnv.OAUTH_KV) {
    return rawEnv;
  }
  if (!rawEnv.OAUTH_STORE) {
    throw new Error("Neither OAUTH_KV nor OAUTH_STORE binding is configured");
  }
  const env = Object.create(rawEnv) as Env;
  Object.defineProperty(env, "OAUTH_KV", {
    value: createDurableObjectKvAdapter(rawEnv.OAUTH_STORE),
    enumerable: true,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(env, "OAUTH_PROVIDER", {
    value: rawEnv.OAUTH_PROVIDER,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return env;
}

const CORS_ALLOW_HEADERS =
  "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version";
const CORS_EXPOSE_HEADERS = "Mcp-Session-Id, WWW-Authenticate";

function withCors(response: Response, request: Request): Response {
  // Never wrap WebSocket 101 Switching Protocols responses
  if (response.status === 101) {
    return response;
  }
  const origin = request.headers.get("Origin") || "*";
  const cloned = new Response(response.body, response);
  cloned.headers.set("Access-Control-Allow-Origin", origin);
  cloned.headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  cloned.headers.set("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
  cloned.headers.set("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
  cloned.headers.set("Access-Control-Max-Age", "86400");
  return cloned;
}

async function handleDefaultRoute(
  request: Request,
  env: Env,
  _ctx: ExecutionContext
): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/authorize") {
    if (request.method === "GET") {
      return handleAuthorizeGet(request, env);
    }
    if (request.method === "POST") {
      return handleAuthorizePost(request, env);
    }
    return new Response("Method Not Allowed", { status: 405 });
  }

  if (url.pathname === "/authorize/send-local-otp" && request.method === "POST") {
    return handleSendLocalOtp(request, env);
  }

  return new Response("Not Found", { status: 404 });
}

const oauthProvider = new OAuthProvider({
  apiRoute: ["/mcp", "/d/"],
  apiHandler: {
    fetch: (request: Request, env: unknown, ctx: ExecutionContext) =>
      handleMcpRequest(request, env as Env, ctx),
  },
  defaultHandler: {
    fetch: (request: Request, env: unknown, ctx: ExecutionContext) =>
      handleDefaultRoute(request, env as Env, ctx),
  },
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
  accessTokenTTL: 3600,
  scopesSupported: SUPPORTED_SCOPES,
  allowImplicitFlow: false,
});

function resolveExpectedDeviceToken(env: Env, deviceId: string): string | null {
  const rawMap = env.DEVICE_TOKENS_JSON?.trim();
  if (rawMap) {
    try {
      const parsed: unknown = JSON.parse(rawMap);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const candidate = (parsed as Record<string, unknown>)[deviceId];
        if (typeof candidate === "string" && candidate.trim()) {
          return candidate.trim();
        }
      }
    } catch {
      console.error("Invalid DEVICE_TOKENS_JSON");
    }
  }
  return env.DEVICE_TOKEN?.trim() || null;
}

async function handleDeviceConnect(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const deviceId = url.searchParams.get("deviceId") || "default";
  const expectedToken = resolveExpectedDeviceToken(env, deviceId);
  if (!expectedToken) {
    return new Response("DEVICE_TOKEN not configured", { status: 500 });
  }

  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token || !constantTimeEqualString(token, expectedToken)) {
    return new Response("Unauthorized device", { status: 401 });
  }

  if (request.headers.get("Upgrade") !== "websocket") {
    return new Response("Expected WebSocket upgrade", { status: 426 });
  }

  const stub = env.DEVICE_RELAY.get(env.DEVICE_RELAY.idFromName(deviceId));

  return stub.fetch(
    new Request(`https://do.internal/internal/connect?deviceId=${encodeURIComponent(deviceId)}`, {
      method: request.method,
      headers: request.headers,
    })
  );
}

async function handleHealth(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const deviceId = url.searchParams.get("deviceId") || "default";
  const stub = env.DEVICE_RELAY.get(env.DEVICE_RELAY.idFromName(deviceId));
  const statusResp = await stub.fetch("https://do.internal/internal/status");
  const status = (await statusResp.json()) as {
    online: boolean;
    lastSeenAt: number | null;
  };

  return new Response(
    JSON.stringify({
      ok: true,
      deviceId,
      bridgeOnline: status.online,
      lastSeenAt: status.lastSeenAt,
      otpMode: resolveAuthOtpMode(env),
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }
  );
}

export default {
  async fetch(request: Request, rawEnv: Env, ctx: ExecutionContext): Promise<Response> {
    const env = resolveEnv(rawEnv);
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }), request);
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return withCors(await handleHealth(request, env), request);
    }

    if (url.pathname === "/device/connect") {
      return handleDeviceConnect(request, env);
    }

    if (url.pathname === "/.well-known/oauth-protected-resource" && request.method === "GET") {
      return withCors(handleProtectedResourceMetadata(request, env), request);
    }

    if (url.pathname === "/.well-known/oauth-authorization-server" && request.method === "GET") {
      return withCors(handleAuthServerMetadata(request, env), request);
    }

    if (url.pathname === "/revoke" && request.method === "POST") {
      await ensureStaticClientsSynced(env);
      return withCors(await handleRevoke(request, env), request);
    }

    let targetRequest = request;
    if (url.pathname === "/register" && request.method === "POST") {
      const guarded = await guardClientRegistration(request, env);
      if (!guarded.ok) {
        return withCors(guarded.response, request);
      }
      targetRequest = guarded.forwardRequest;
    }

    if (url.pathname === "/token" && request.method === "POST") {
      await ensureStaticClientsSynced(env);
      // Clone and inspect client_id in case CIMD client metadata needs caching
      const cloned = request.clone();
      const ct = cloned.headers.get("Content-Type") || "";
      if (ct.includes("application/x-www-form-urlencoded")) {
        const params = new URLSearchParams(await cloned.text());
        const cid = params.get("client_id");
        if (cid && cid.startsWith("https://")) {
          await ensureCimdClientCached(env, cid);
        }
      }
    }

    let response = await oauthProvider.fetch(targetRequest, env, ctx);
    if (url.pathname === "/mcp" || url.pathname.startsWith("/d/")) {
      response = rewriteUnauthorizedWithResourceMetadata(request, env, response);
    }

    return withCors(response, request);
  },
} satisfies ExportedHandler<Env>;
