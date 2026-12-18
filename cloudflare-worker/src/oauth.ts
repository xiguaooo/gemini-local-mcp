/**
 * Stateless OAuth 2.1 Authorization Server (PKCE S256 + Dynamic Client Registration)
 * for Gemini custom MCP connectors.
 *
 * All authorization codes and tokens are signed with HMAC-SHA256 using
 * `env.MCP_AUTH_TOKEN`, so no extra KV/R2 bindings are required on Cloudflare
 * Workers Free Tier.
 */

const AUTH_CODE_TTL_SECONDS = 300; // 5 minutes
const ACCESS_TOKEN_TTL_SECONDS = 86400; // 24 hours
const REFRESH_TOKEN_TTL_SECONDS = 30 * 86400; // 30 days

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + "=".repeat(padLen));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.length !== bufB.length) return false;
  let diff = 0;
  for (let i = 0; i < bufA.length; i++) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

async function getHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(`gemini-local-mcp-oauth:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function signPayload(
  payload: Record<string, unknown>,
  secret: string
): Promise<string> {
  const data = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await getHmacKey(secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(data))
  );
  return `${data}.${bytesToBase64Url(sig)}`;
}

async function verifyPayload<T extends Record<string, unknown>>(
  token: string,
  secret: string
): Promise<T | null> {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [data, sigB64] = parts;
  if (!data || !sigB64) return null;

  try {
    const key = await getHmacKey(secret);
    const sig = base64UrlToBytes(sigB64);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sig,
      encoder.encode(data)
    );
    if (!valid) return null;
    const payload = JSON.parse(decoder.decode(base64UrlToBytes(data))) as T;
    if (typeof payload.exp === "number" && Date.now() > payload.exp) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return bytesToBase64Url(new Uint8Array(digest));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export async function verifyOAuthAccessToken(
  token: string,
  secret: string | undefined
): Promise<boolean> {
  if (!secret) return true;
  if (constantTimeEqual(token, secret)) return true;
  const payload = await verifyPayload<{ typ?: string; exp?: number }>(
    token,
    secret
  );
  return payload !== null && payload.typ === "access";
}

export function getProtectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp"],
  };
}

export function getAuthorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: [
      "none",
      "client_secret_post",
      "client_secret_basic",
    ],
    scopes_supported: ["mcp"],
  };
}

export async function handleOAuthRegister(request: Request): Promise<Response> {
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return new Response(JSON.stringify({ error: "invalid_request" }), {
      status: 400,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  const redirectUris = Array.isArray(body.redirect_uris)
    ? body.redirect_uris.filter((u): u is string => typeof u === "string")
    : [];

  if (redirectUris.length === 0) {
    return new Response(
      JSON.stringify({
        error: "invalid_redirect_uri",
        error_description: "redirect_uris is required",
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      }
    );
  }

  const clientId = `mcp-${crypto.randomUUID()}`;
  const response = {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name:
      typeof body.client_name === "string" ? body.client_name : "Gemini MCP Client",
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "mcp",
  };

  return new Response(JSON.stringify(response), {
    status: 201,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function renderAuthorizeHtml(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  error?: string;
}): Response {
  const errBlock = params.error
    ? `<div class="err">${escapeHtml(params.error)}</div>`
    : "";

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>授权连接 Gemini Local MCP</title>
  <style>
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;box-sizing:border-box}
    .card{background:#1e293b;border:1px solid #334155;border-radius:16px;max-width:420px;width:100%;padding:28px;box-shadow:0 20px 50px rgba(0,0,0,.4)}
    h1{font-size:20px;margin:0 0 8px}
    p{font-size:14px;color:#cbd5e1;line-height:1.5;margin:0 0 18px}
    label{display:block;font-size:13px;color:#e2e8f0;margin-bottom:6px;font-weight:600}
    input[type=password]{width:100%;padding:12px;border-radius:10px;border:1px solid #475569;background:#0f172a;color:#fff;font-size:14px;box-sizing:border-box}
    button{width:100%;margin-top:16px;padding:12px;border:0;border-radius:10px;background:#3b82f6;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
    button:hover{background:#2563eb}
    .err{background:rgba(239,68,68,.15);border:1px solid #ef4444;color:#fecaca;border-radius:10px;padding:10px 12px;font-size:13px;margin-bottom:14px}
    .meta{margin-top:14px;font-size:12px;color:#94a3b8;word-break:break-all}
    code{background:#0f172a;padding:2px 6px;border-radius:6px;color:#93c5fd}
  </style>
</head>
<body>
  <div class="card">
    <h1>授权连接本地 MCP</h1>
    <p>请输入部署时生成的 <code>MCP_AUTH_TOKEN</code>（位于 <code>.deploy-secrets.env</code>），以允许 Gemini 访问你的本地文件、终端与 Computer Use 工具。</p>
    ${errBlock}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <label for="token">MCP_AUTH_TOKEN</label>
      <input id="token" name="token" type="password" placeholder="粘贴你的 MCP_AUTH_TOKEN" required autofocus />
      <button type="submit">授权并连接</button>
    </form>
    <div class="meta">回调地址：${escapeHtml(params.redirectUri)}</div>
  </div>
</body>
</html>`;

  return new Response(html, {
    status: params.error ? 401 : 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export async function handleOAuthAuthorize(
  request: Request,
  mcpAuthToken: string | undefined
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET") {
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const clientId = url.searchParams.get("client_id") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const codeChallenge = url.searchParams.get("code_challenge") ?? "";
    const codeChallengeMethod =
      url.searchParams.get("code_challenge_method") ?? "S256";
    const scope = url.searchParams.get("scope") ?? "mcp";

    if (!redirectUri) {
      return new Response("Missing redirect_uri", { status: 400 });
    }

    return renderAuthorizeHtml({
      clientId,
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod,
      scope,
    });
  }

  if (request.method === "POST") {
    const form = await request.formData();
    const token = String(form.get("token") ?? "").trim();
    const clientId = String(form.get("client_id") ?? "");
    const redirectUri = String(form.get("redirect_uri") ?? "");
    const state = String(form.get("state") ?? "");
    const codeChallenge = String(form.get("code_challenge") ?? "");
    const codeChallengeMethod = String(
      form.get("code_challenge_method") ?? "S256"
    );
    const scope = String(form.get("scope") ?? "mcp");

    if (!redirectUri) {
      return new Response("Missing redirect_uri", { status: 400 });
    }

    if (!mcpAuthToken) {
      return new Response(
        "Server MCP_AUTH_TOKEN is not configured. Please set it via wrangler secret put MCP_AUTH_TOKEN.",
        { status: 500 }
      );
    }

    if (!token || !constantTimeEqual(token, mcpAuthToken)) {
      return renderAuthorizeHtml({
        clientId,
        redirectUri,
        state,
        codeChallenge,
        codeChallengeMethod,
        scope,
        error: "MCP_AUTH_TOKEN 不正确，请检查 .deploy-secrets.env 后重试。",
      });
    }

    const code = await signPayload(
      {
        typ: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        code_challenge_method: codeChallengeMethod,
        scope,
        exp: Date.now() + AUTH_CODE_TTL_SECONDS * 1000,
      },
      mcpAuthToken
    );

    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    if (state) target.searchParams.set("state", state);

    return Response.redirect(target.toString(), 302);
  }

  return new Response("Method Not Allowed", { status: 405 });
}

export async function handleOAuthToken(
  request: Request,
  mcpAuthToken: string | undefined
): Promise<Response> {
  if (!mcpAuthToken) {
    return new Response(
      JSON.stringify({
        error: "server_error",
        error_description: "MCP_AUTH_TOKEN is not configured",
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      }
    );
  }

  const contentType = (request.headers.get("Content-Type") ?? "").toLowerCase();
  let params: Record<string, string> = {};

  if (contentType.includes("application/json")) {
    const raw = (await request.json()) as Record<string, unknown>;
    for (const [k, v] of Object.entries(raw)) {
      if (v !== undefined && v !== null) params[k] = String(v);
    }
  } else {
    const text = await request.text();
    const sp = new URLSearchParams(text);
    sp.forEach((v, k) => {
      params[k] = v;
    });
  }

  const grantType = params.grant_type;

  if (grantType === "authorization_code") {
    const code = params.code ?? "";
    const codeVerifier = params.code_verifier ?? "";
    const redirectUri = params.redirect_uri ?? "";

    const payload = await verifyPayload<{
      typ?: string;
      redirect_uri?: string;
      code_challenge?: string;
      code_challenge_method?: string;
      scope?: string;
      exp?: number;
    }>(code, mcpAuthToken);

    if (!payload || payload.typ !== "code") {
      return new Response(
        JSON.stringify({ error: "invalid_grant", error_description: "Invalid or expired authorization code" }),
        {
          status: 400,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        }
      );
    }

    if (redirectUri && payload.redirect_uri && redirectUri !== payload.redirect_uri) {
      return new Response(
        JSON.stringify({ error: "invalid_grant", error_description: "redirect_uri mismatch" }),
        {
          status: 400,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        }
      );
    }

    if (payload.code_challenge) {
      if (!codeVerifier) {
        return new Response(
          JSON.stringify({ error: "invalid_grant", error_description: "code_verifier is required" }),
          {
            status: 400,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          }
        );
      }
      const method = (payload.code_challenge_method || "S256").toUpperCase();
      const computed =
        method === "S256" ? await sha256Base64Url(codeVerifier) : codeVerifier;
      if (!constantTimeEqual(computed, payload.code_challenge)) {
        return new Response(
          JSON.stringify({ error: "invalid_grant", error_description: "PKCE verification failed" }),
          {
            status: 400,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          }
        );
      }
    }

    const accessToken = await signPayload(
      {
        typ: "access",
        scope: payload.scope || "mcp",
        exp: Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000,
      },
      mcpAuthToken
    );

    const refreshToken = await signPayload(
      {
        typ: "refresh",
        scope: payload.scope || "mcp",
        exp: Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000,
      },
      mcpAuthToken
    );

    return new Response(
      JSON.stringify({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SECONDS,
        refresh_token: refreshToken,
        scope: payload.scope || "mcp",
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }
    );
  }

  if (grantType === "refresh_token") {
    const refreshTokenIn = params.refresh_token ?? "";
    const payload = await verifyPayload<{
      typ?: string;
      scope?: string;
      exp?: number;
    }>(refreshTokenIn, mcpAuthToken);

    if (!payload || payload.typ !== "refresh") {
      return new Response(
        JSON.stringify({ error: "invalid_grant", error_description: "Invalid or expired refresh token" }),
        {
          status: 400,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        }
      );
    }

    const accessToken = await signPayload(
      {
        typ: "access",
        scope: payload.scope || "mcp",
        exp: Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000,
      },
      mcpAuthToken
    );

    const refreshTokenOut = await signPayload(
      {
        typ: "refresh",
        scope: payload.scope || "mcp",
        exp: Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000,
      },
      mcpAuthToken
    );

    return new Response(
      JSON.stringify({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_TTL_SECONDS,
        refresh_token: refreshTokenOut,
        scope: payload.scope || "mcp",
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }
    );
  }

  return new Response(
    JSON.stringify({ error: "unsupported_grant_type" }),
    {
      status: 400,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    }
  );
}
