import { LocalBridgeDO, type Env } from "./durable_object";
import { MCP_TOOLS, formatToolResult } from "./mcp_tools";
import {
  getAuthorizationServerMetadata,
  getProtectedResourceMetadata,
  handleOAuthAuthorize,
  handleOAuthRegister,
  handleOAuthToken,
  verifyOAuthAccessToken,
} from "./oauth";

export { LocalBridgeDO };

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"];
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SCREENSHOT_TTL_SECONDS = 1800;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

function withCors(
  response: Response,
  extraHeaders?: Record<string, string>
): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    headers.set(k, v);
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>
): Response {
  return withCors(
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    }),
    extraHeaders
  );
}

function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const bufA = enc.encode(a);
  const bufB = enc.encode(b);
  if (bufA.length !== bufB.length) return false;
  let diff = 0;
  for (let i = 0; i < bufA.length; i++) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("Authorization");
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match ? match[1].trim() : null;
}

function isAuthorized(
  request: Request,
  expectedSecret: string | undefined,
  allowQueryToken = false
): boolean {
  if (!expectedSecret) return true;
  const bearer = extractBearerToken(request);
  if (bearer && constantTimeEqual(bearer, expectedSecret)) {
    return true;
  }
  if (allowQueryToken) {
    const token = new URL(request.url).searchParams.get("token");
    if (token && constantTimeEqual(token, expectedSecret)) {
      return true;
    }
  }
  return false;
}

function generateRandomToken(byteLength = 24): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64ToUint8Array(base64: string): Uint8Array {
  const cleaned = base64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function getBridgeStub(env: Env): DurableObjectStub<LocalBridgeDO> {
  const id = env.LOCAL_BRIDGE.idFromName("default");
  return env.LOCAL_BRIDGE.get(id);
}

async function isMcpAuthorized(
  request: Request,
  expectedSecret: string | undefined,
  allowQueryToken = false
): Promise<boolean> {
  if (!expectedSecret) return true;
  const bearer = extractBearerToken(request);
  if (bearer && (await verifyOAuthAccessToken(bearer, expectedSecret))) {
    return true;
  }
  if (allowQueryToken) {
    const token = new URL(request.url).searchParams.get("token");
    if (token && (await verifyOAuthAccessToken(token, expectedSecret))) {
      return true;
    }
  }
  return false;
}

function mcpUnauthorizedResponse(url: URL): Response {
  const origin = getPublicOrigin(url);
  return jsonResponse({ error: "Unauthorized" }, 401, {
    "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
  });
}

function getPublicOrigin(url: URL): string {
  const isLocal =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]";
  if (!isLocal && url.protocol === "http:") {
    return `https://${url.host}`;
  }
  return url.origin;
}

async function handleJsonRpcMethod(
  req: JsonRpcRequest,
  stub: DurableObjectStub<LocalBridgeDO>
): Promise<JsonRpcResponse | null> {
  const id = req.id ?? null;

  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid Request" },
    };
  }

  const method = req.method;

  // Notifications do not expect a JSON-RPC response payload.
  if (method.startsWith("notifications/") || req.id === undefined) {
    return null;
  }

  switch (method) {
    case "initialize": {
      const requestedVersion =
        typeof req.params?.protocolVersion === "string"
          ? req.params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(
        requestedVersion
      )
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION;

      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "gemini-local-mcp",
            version: "1.0.0",
          },
        },
      };
    }

    case "ping": {
      return {
        jsonrpc: "2.0",
        id,
        result: {},
      };
    }

    case "tools/list": {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: MCP_TOOLS,
        },
      };
    }

    case "tools/call": {
      const toolName = req.params?.name;
      if (typeof toolName !== "string" || !toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Missing required parameter: name" },
        };
      }

      const toolExists = MCP_TOOLS.some((t) => t.name === toolName);
      if (!toolExists) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        };
      }

      const rawArgs = req.params?.arguments;
      const args =
        rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};

      try {
        const result = await stub.callTool(toolName, args);
        return {
          jsonrpc: "2.0",
          id,
          result: formatToolResult(toolName, result),
        };
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Tool execution failed";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: message }],
            isError: true,
          },
        };
      }
    }

    default: {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    }
  }
}

async function handleMcpPost(
  request: Request,
  stub: DurableObjectStub<LocalBridgeDO>
): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON" },
      },
      400
    );
  }

  const sessionId =
    request.headers.get("Mcp-Session-Id") ?? crypto.randomUUID();
  const sessionHeaders = { "Mcp-Session-Id": sessionId };

  if (Array.isArray(body)) {
    if (body.length === 0) {
      return jsonResponse(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request: empty batch" },
        },
        400,
        sessionHeaders
      );
    }

    const responses = (
      await Promise.all(
        body.map((item) =>
          handleJsonRpcMethod(
            (item && typeof item === "object" ? item : {}) as JsonRpcRequest,
            stub
          )
        )
      )
    ).filter((r): r is JsonRpcResponse => r !== null);

    if (responses.length === 0) {
      return withCors(new Response(null, { status: 202 }), sessionHeaders);
    }
    return jsonResponse(responses, 200, sessionHeaders);
  }

  if (!body || typeof body !== "object") {
    return jsonResponse(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      },
      400,
      sessionHeaders
    );
  }

  const rpcResponse = await handleJsonRpcMethod(body as JsonRpcRequest, stub);
  if (rpcResponse === null) {
    return withCors(new Response(null, { status: 202 }), sessionHeaders);
  }

  return jsonResponse(rpcResponse, 200, sessionHeaders);
}

function handleMcpGet(request: Request): Response {
  const sessionId =
    request.headers.get("Mcp-Session-Id") ?? crypto.randomUUID();
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(": connected\n\n"));
      timer = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        } catch {
          if (timer) clearInterval(timer);
        }
      }, 25_000);

      request.signal.addEventListener("abort", () => {
        if (timer) clearInterval(timer);
        try {
          controller.close();
        } catch {
          // ignore
        }
      });
    },
    cancel() {
      if (timer) clearInterval(timer);
    },
  });

  return withCors(
    new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    }),
    { "Mcp-Session-Id": sessionId }
  );
}

async function handleUploadScreenshot(
  request: Request,
  env: Env,
  stub: DurableObjectStub<LocalBridgeDO>,
  url: URL
): Promise<Response> {
  const contentType = (request.headers.get("Content-Type") || "").toLowerCase();

  let bytes: Uint8Array;
  let mimeType = "image/png";

  if (contentType.includes("application/json")) {
    let payload: { base64?: string; data?: string; mimeType?: string };
    try {
      payload = (await request.json()) as {
        base64?: string;
        data?: string;
        mimeType?: string;
      };
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }

    const rawBase64 = payload.base64 ?? payload.data;
    if (typeof rawBase64 !== "string" || rawBase64.length === 0) {
      return jsonResponse({ error: "Missing base64 image data" }, 400);
    }

    if (payload.mimeType === "image/webp" || payload.mimeType === "image/png") {
      mimeType = payload.mimeType;
    }

    try {
      bytes = base64ToUint8Array(rawBase64);
    } catch {
      return jsonResponse({ error: "Invalid base64 encoding" }, 400);
    }
  } else {
    if (contentType.includes("image/webp")) {
      mimeType = "image/webp";
    } else if (
      contentType.includes("image/png") ||
      contentType === "" ||
      contentType.includes("application/octet-stream")
    ) {
      mimeType = "image/png";
    } else {
      return jsonResponse(
        { error: "Unsupported Content-Type; expected image/png, image/webp, or application/json" },
        400
      );
    }

    const buffer = await request.arrayBuffer();
    bytes = new Uint8Array(buffer);
  }

  if (bytes.byteLength === 0) {
    return jsonResponse({ error: "Empty screenshot payload" }, 400);
  }

  const id = crypto.randomUUID();
  const viewToken = generateRandomToken(24);
  const expiresAt = Date.now() + SCREENSHOT_TTL_SECONDS * 1000;

  if (env.SCREENSHOTS_BUCKET) {
    await env.SCREENSHOTS_BUCKET.put(id, bytes, {
      httpMetadata: { contentType: mimeType },
      customMetadata: {
        viewToken,
        expiresAt: String(expiresAt),
      },
    });
  } else {
    await stub.storeScreenshot(
      id,
      viewToken,
      mimeType,
      bytes.buffer as ArrayBuffer,
      SCREENSHOT_TTL_SECONDS * 1000
    );
  }

  const origin = getPublicOrigin(url);
  const screenshotUrl = `${origin}/screenshots/${id}?token=${encodeURIComponent(viewToken)}`;

  return jsonResponse(
    {
      id,
      url: screenshotUrl,
      expiresInSeconds: SCREENSHOT_TTL_SECONDS,
    },
    201
  );
}

async function handleGetScreenshot(
  id: string,
  token: string | null,
  env: Env,
  stub: DurableObjectStub<LocalBridgeDO>
): Promise<Response> {
  if (!token) {
    return jsonResponse({ error: "Missing view token" }, 401);
  }

  if (env.SCREENSHOTS_BUCKET) {
    const obj = await env.SCREENSHOTS_BUCKET.get(id);
    if (!obj) {
      return jsonResponse({ error: "Screenshot not found" }, 404);
    }

    const expectedToken = obj.customMetadata?.viewToken;
    const expiresAtStr = obj.customMetadata?.expiresAt;
    const expiresAt = expiresAtStr ? Number(expiresAtStr) : 0;

    if (!expectedToken || !constantTimeEqual(token, expectedToken)) {
      return jsonResponse({ error: "Invalid view token" }, 403);
    }

    if (expiresAt > 0 && Date.now() > expiresAt) {
      await env.SCREENSHOTS_BUCKET.delete(id);
      return jsonResponse({ error: "Screenshot expired" }, 404);
    }

    const mimeType = obj.httpMetadata?.contentType ?? "image/png";
    return withCors(
      new Response(obj.body, {
        status: 200,
        headers: {
          "Content-Type": mimeType,
          "Cache-Control": `public, max-age=${SCREENSHOT_TTL_SECONDS}`,
        },
      })
    );
  }

  const shot = await stub.getScreenshot(id, token);
  if (!shot) {
    return jsonResponse({ error: "Screenshot not found or invalid token" }, 404);
  }

  return withCors(
    new Response(shot.data, {
      status: 200,
      headers: {
        "Content-Type": shot.mimeType,
        "Cache-Control": `public, max-age=${SCREENSHOT_TTL_SECONDS}`,
      },
    })
  );
}

export default {
  async fetch(
    request: Request,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<Response> {
    if (request.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }));
    }

    const url = new URL(request.url);
    const stub = getBridgeStub(env);

    // Health check
    if (request.method === "GET" && url.pathname === "/health") {
      const agentConnected = await stub.isAgentConnected();
      return jsonResponse({
        status: "ok",
        agentConnected,
        timestamp: new Date().toISOString(),
      });
    }

    // OAuth 2.1 Discovery & Endpoints (required by Gemini custom MCP connectors)
    if (
      request.method === "GET" &&
      (url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      return jsonResponse(getProtectedResourceMetadata(getPublicOrigin(url)));
    }

    if (
      request.method === "GET" &&
      (url.pathname === "/.well-known/oauth-authorization-server" ||
        url.pathname === "/.well-known/openid-configuration")
    ) {
      return jsonResponse(getAuthorizationServerMetadata(getPublicOrigin(url)));
    }

    if (request.method === "POST" && url.pathname === "/oauth/register") {
      return withCors(await handleOAuthRegister(request));
    }

    if (
      (request.method === "GET" || request.method === "POST") &&
      url.pathname === "/oauth/authorize"
    ) {
      return withCors(await handleOAuthAuthorize(request, env.MCP_AUTH_TOKEN));
    }

    if (request.method === "POST" && url.pathname === "/oauth/token") {
      return withCors(await handleOAuthToken(request, env.MCP_AUTH_TOKEN));
    }

    // Streamable HTTP MCP endpoint
    if (url.pathname === "/mcp") {
      if (!(await isMcpAuthorized(request, env.MCP_AUTH_TOKEN, false))) {
        return mcpUnauthorizedResponse(url);
      }
      if (request.method === "POST") {
        return handleMcpPost(request, stub);
      }
      if (request.method === "GET") {
        return handleMcpGet(request);
      }
      return jsonResponse({ error: "Method Not Allowed" }, 405);
    }

    // Legacy SSE MCP endpoints
    if (request.method === "GET" && url.pathname === "/sse") {
      if (!(await isMcpAuthorized(request, env.MCP_AUTH_TOKEN, true))) {
        return mcpUnauthorizedResponse(url);
      }
      const sseResponse = await stub.fetch(request);
      return withCors(sseResponse);
    }

    if (request.method === "POST" && url.pathname === "/messages") {
      if (!(await isMcpAuthorized(request, env.MCP_AUTH_TOKEN, true))) {
        return mcpUnauthorizedResponse(url);
      }
      const sessionId = url.searchParams.get("sessionId");
      if (!sessionId) {
        return jsonResponse({ error: "Missing sessionId" }, 400);
      }

      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON" }, 400);
      }

      const rpcResponse = await handleJsonRpcMethod(
        body as JsonRpcRequest,
        stub
      );

      if (rpcResponse !== null) {
        const pushed = await stub.pushSseMessage(sessionId, rpcResponse);
        if (!pushed) {
          return jsonResponse({ error: "SSE session not found" }, 404);
        }
      }

      return withCors(new Response("Accepted", { status: 202 }));
    }

    // Local agent WebSocket bridge
    if (request.method === "GET" && url.pathname === "/ws/agent") {
      if (!isAuthorized(request, env.AGENT_SECRET, true)) {
        return jsonResponse({ error: "Unauthorized" }, 401);
      }
      return stub.fetch(request);
    }

    // Screenshot upload from local agent
    if (request.method === "POST" && url.pathname === "/api/screenshots") {
      if (!isAuthorized(request, env.AGENT_SECRET, true)) {
        return jsonResponse({ error: "Unauthorized" }, 401);
      }
      return handleUploadScreenshot(request, env, stub, url);
    }

    // Public token-authenticated screenshot retrieval
    if (request.method === "GET" && url.pathname.startsWith("/screenshots/")) {
      const id = decodeURIComponent(
        url.pathname.slice("/screenshots/".length)
      ).replace(/\/+$/, "");
      if (!id || id.includes("/")) {
        return jsonResponse({ error: "Invalid screenshot ID" }, 400);
      }
      const token = url.searchParams.get("token");
      return handleGetScreenshot(id, token, env, stub);
    }

    return jsonResponse({ error: "Not Found" }, 404);
  },
};
