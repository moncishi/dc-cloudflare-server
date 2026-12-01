import {
  RPC_ERR_LOCAL_MCP,
  RPC_TIMEOUT_MS,
  SSE_KEEPALIVE_MS,
} from "./protocol.js";
import type {
  AuthProps,
  DeviceHelloInfo,
  Env,
  JsonRpcRequest,
  JsonRpcResponse,
} from "./types.js";

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

function extractDeviceId(pathname: string): string {
  const match = pathname.match(/^\/d\/([^/]+)\/mcp\/?$/);
  if (match && match[1]) {
    return decodeURIComponent(match[1]);
  }
  return "default";
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

function jsonResponse(
  body: unknown,
  status: number = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

async function getRelayStatus(
  stub: DurableObjectStub
): Promise<{ online: boolean; lastSeenAt: number | null; helloInfo: DeviceHelloInfo | null }> {
  const resp = await stub.fetch("https://do.internal/internal/status");
  return (await resp.json()) as {
    online: boolean;
    lastSeenAt: number | null;
    helloInfo: DeviceHelloInfo | null;
  };
}

async function dispatchSingleRpc(
  req: JsonRpcRequest,
  stub: DurableObjectStub,
  authProps: AuthProps | undefined,
  sessionId: string
): Promise<JsonRpcResponse | null> {
  const id = req.id ?? null;

  // Notifications have no id and expect no JSON-RPC response
  if (req.id === undefined || req.method.startsWith("notifications/")) {
    return null;
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "initialize") {
    const requestedVersion =
      typeof req.params?.protocolVersion === "string"
        ? req.params.protocolVersion
        : SUPPORTED_PROTOCOL_VERSIONS[0];
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
      ? requestedVersion
      : SUPPORTED_PROTOCOL_VERSIONS[0];

    const status = await getRelayStatus(stub);
    const serverInfo = status.helloInfo?.serverInfo ?? {
      name: "desktop-commander",
      version: "0.3.5",
    };
    const capabilities = status.helloInfo?.capabilities ?? {
      tools: {},
      resources: {},
      prompts: {},
    };
    const instructions = status.helloInfo?.instructions;

    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities,
        serverInfo,
        ...(instructions ? { instructions } : {}),
      },
    };
  }

  const rpcReqId = crypto.randomUUID();
  const doResp = await stub.fetch("https://do.internal/internal/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      reqId: rpcReqId,
      method: req.method,
      params: req.params,
      meta: {
        clientId: authProps?.clientId,
        scope: authProps?.scope?.join(" "),
        sessionId,
      },
      timeoutMs: RPC_TIMEOUT_MS,
    }),
  });

  const payload = (await doResp.json()) as {
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
  };

  if (payload.error) {
    return jsonRpcError(
      id,
      payload.error.code ?? RPC_ERR_LOCAL_MCP,
      payload.error.message ?? "Unknown relay error",
      payload.error.data
    );
  }

  return {
    jsonrpc: "2.0",
    id,
    result: payload.result ?? {},
  };
}

export async function handleMcpRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const url = new URL(request.url);
  const deviceId = extractDeviceId(url.pathname);
  const stub = env.DEVICE_RELAY.get(env.DEVICE_RELAY.idFromName(deviceId));
  const authProps = (ctx as ExecutionContext & { props?: AuthProps }).props;

  if (request.method === "DELETE") {
    return new Response(null, { status: 204 });
  }

  if (request.method === "GET") {
    const accept = request.headers.get("Accept") || "";
    if (!accept.includes("text/event-stream")) {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const sessionId = request.headers.get("Mcp-Session-Id") || crypto.randomUUID();
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();

    const timer = setInterval(() => {
      writer.write(encoder.encode(": ping\n\n")).catch(() => {});
    }, SSE_KEEPALIVE_MS);

    const cleanup = () => {
      clearInterval(timer);
      writer.close().catch(() => {});
    };

    request.signal.addEventListener("abort", cleanup, { once: true });
    ctx.waitUntil(
      new Promise<void>((resolve) => {
        request.signal.addEventListener(
          "abort",
          () => {
            cleanup();
            resolve();
          },
          { once: true }
        );
      })
    );

    return new Response(readable, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "Mcp-Session-Id": sessionId,
      },
    });
  }

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  let parsedBody: unknown;
  try {
    parsedBody = await request.json();
  } catch {
    return jsonResponse(jsonRpcError(null, -32700, "Parse error: invalid JSON"), 400);
  }

  const isBatch = Array.isArray(parsedBody);
  const requests: JsonRpcRequest[] = isBatch
    ? (parsedBody as JsonRpcRequest[])
    : [parsedBody as JsonRpcRequest];

  if (
    requests.length === 0 ||
    requests.some((r) => !r || typeof r !== "object" || typeof r.method !== "string")
  ) {
    return jsonResponse(jsonRpcError(null, -32600, "Invalid Request"), 400);
  }

  const sessionId = request.headers.get("Mcp-Session-Id") || crypto.randomUUID();
  const sessionHeaders: Record<string, string> = {
    "Mcp-Session-Id": sessionId,
  };

  // Pure notification requests return 202 Accepted per MCP Streamable HTTP spec
  const hasAnyCallRequiringResponse = requests.some(
    (r) => r.id !== undefined && !r.method.startsWith("notifications/")
  );
  if (!hasAnyCallRequiringResponse) {
    return new Response(null, { status: 202, headers: sessionHeaders });
  }

  const accept = request.headers.get("Accept") || "";
  const wantsSse = accept.includes("text/event-stream");
  const needsRelayForward = requests.some(
    (r) =>
      r.id !== undefined &&
      !r.method.startsWith("notifications/") &&
      r.method !== "ping" &&
      r.method !== "initialize"
  );

  if (!wantsSse || !needsRelayForward) {
    const responses = (
      await Promise.all(
        requests.map((r) => dispatchSingleRpc(r, stub, authProps, sessionId))
      )
    ).filter((r): r is JsonRpcResponse => r !== null);

    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: sessionHeaders });
    }
    return jsonResponse(isBatch ? responses : responses[0], 200, sessionHeaders);
  }

  // Streamable HTTP SSE mode with 15s keepalive comments during long-running tool calls
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();

  ctx.waitUntil(
    (async () => {
      const timer = setInterval(() => {
        writer.write(encoder.encode(": ping\n\n")).catch(() => {});
      }, SSE_KEEPALIVE_MS);

      try {
        const responses = (
          await Promise.all(
            requests.map((r) => dispatchSingleRpc(r, stub, authProps, sessionId))
          )
        ).filter((r): r is JsonRpcResponse => r !== null);

        if (responses.length > 0) {
          const payload = isBatch ? responses : responses[0];
          await writer.write(
            encoder.encode(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
          );
        }
      } catch (err) {
        const fallback = jsonRpcError(
          requests[0]?.id ?? null,
          RPC_ERR_LOCAL_MCP,
          err instanceof Error ? err.message : String(err)
        );
        await writer
          .write(encoder.encode(`event: message\ndata: ${JSON.stringify(fallback)}\n\n`))
          .catch(() => {});
      } finally {
        clearInterval(timer);
        await writer.close().catch(() => {});
      }
    })()
  );

  return new Response(readable, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      ...sessionHeaders,
    },
  });
}
