import { DurableObject } from "cloudflare:workers";

export interface Env {
  LOCAL_BRIDGE: DurableObjectNamespace<LocalBridgeDO>;
  SCREENSHOTS_BUCKET?: R2Bucket;
  MCP_AUTH_TOKEN?: string;
  AGENT_SECRET?: string;
}

interface PendingToolCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface AgentIncomingMessage {
  id?: string;
  type?: string;
  result?: unknown;
  error?: string | { message?: string; code?: number };
}

interface SseSession {
  controller: ReadableStreamDefaultController<Uint8Array>;
  keepaliveTimer: ReturnType<typeof setInterval>;
}

const TOOL_CALL_TIMEOUT_MS = 45_000;
const MAX_SCREENSHOT_TTL_MS = 30 * 60 * 1000;
const CHUNK_SIZE_BYTES = 64 * 1024;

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

export class LocalBridgeDO extends DurableObject<Env> {
  private pendingCalls = new Map<string, PendingToolCall>();
  private sseSessions = new Map<string, SseSession>();
  private encoder = new TextEncoder();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    // Automatically respond to plain "ping" text frames without waking the DO.
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong")
    );

    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS screenshots (
          id TEXT PRIMARY KEY,
          view_token TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          size INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS screenshot_chunks (
          id TEXT NOT NULL,
          chunk_index INTEGER NOT NULL,
          data BLOB NOT NULL,
          PRIMARY KEY (id, chunk_index)
        );
        CREATE INDEX IF NOT EXISTS idx_screenshots_expires_at
          ON screenshots (expires_at);
      `);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws/agent") {
      return this.handleAgentWebSocket(request);
    }

    if (url.pathname === "/sse") {
      return this.handleSseStream(request);
    }

    return new Response("Not Found", { status: 404 });
  }

  private handleAgentWebSocket(request: Request): Response {
    const upgradeHeader = request.headers.get("Upgrade");
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
      return new Response("Expected Upgrade: websocket", { status: 426 });
    }

    // Close any previous active agent socket and reject stale pending calls.
    for (const existing of this.ctx.getWebSockets("agent")) {
      try {
        existing.close(1000, "Replaced by new agent connection");
      } catch {
        // Ignore already-closed sockets.
      }
    }
    this.rejectAllPending("Replaced by new local agent connection");

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server, ["agent"]);

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  private handleSseStream(request: Request): Response {
    const sessionId = crypto.randomUUID();
    const encoder = this.encoder;

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const endpointEvent = `event: endpoint\ndata: /messages?sessionId=${sessionId}\n\n`;
        controller.enqueue(encoder.encode(endpointEvent));

        const keepaliveTimer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            this.cleanupSseSession(sessionId);
          }
        }, 25_000);

        this.sseSessions.set(sessionId, { controller, keepaliveTimer });

        request.signal.addEventListener("abort", () => {
          this.cleanupSseSession(sessionId);
        });
      },
      cancel: () => {
        this.cleanupSseSession(sessionId);
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  }

  private cleanupSseSession(sessionId: string): void {
    const session = this.sseSessions.get(sessionId);
    if (!session) return;
    clearInterval(session.keepaliveTimer);
    this.sseSessions.delete(sessionId);
    try {
      session.controller.close();
    } catch {
      // Ignore already-closed stream.
    }
  }

  pushSseMessage(sessionId: string, payload: unknown): boolean {
    const session = this.sseSessions.get(sessionId);
    if (!session) return false;
    try {
      const data = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
      session.controller.enqueue(this.encoder.encode(data));
      return true;
    } catch {
      this.cleanupSseSession(sessionId);
      return false;
    }
  }

  isAgentConnected(): boolean {
    return this.ctx
      .getWebSockets("agent")
      .some((ws) => ws.readyState === WebSocket.OPEN);
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const sockets = this.ctx.getWebSockets("agent");
    const ws = sockets.find((s) => s.readyState === WebSocket.OPEN);
    if (!ws) {
      throw new Error("Local agent is not connected");
    }

    const id = crypto.randomUUID();

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(id);
        reject(
          new Error(
            `Tool call "${toolName}" timed out after ${TOOL_CALL_TIMEOUT_MS / 1000}s`
          )
        );
      }, TOOL_CALL_TIMEOUT_MS);

      this.pendingCalls.set(id, { resolve, reject, timer });

      try {
        ws.send(
          JSON.stringify({
            id,
            type: "tool_call",
            tool: toolName,
            args,
          })
        );
      } catch (err) {
        clearTimeout(timer);
        this.pendingCalls.delete(id);
        reject(
          err instanceof Error
            ? err
            : new Error("Failed to send tool call to local agent")
        );
      }
    });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    let raw: string;
    if (typeof message === "string") {
      raw = message;
    } else {
      raw = new TextDecoder().decode(message);
    }

    if (raw === "ping") {
      ws.send("pong");
      return;
    }
    if (raw === "pong") {
      return;
    }

    let parsed: AgentIncomingMessage;
    try {
      parsed = JSON.parse(raw) as AgentIncomingMessage;
    } catch {
      return;
    }

    if (parsed.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", timestamp: Date.now() }));
      return;
    }

    if (parsed.type === "pong") {
      return;
    }

    if (parsed.id && this.pendingCalls.has(parsed.id)) {
      const pending = this.pendingCalls.get(parsed.id)!;
      clearTimeout(pending.timer);
      this.pendingCalls.delete(parsed.id);

      if (parsed.error !== undefined && parsed.error !== null) {
        const msg =
          typeof parsed.error === "string"
            ? parsed.error
            : parsed.error.message ?? JSON.stringify(parsed.error);
        pending.reject(new Error(msg));
      } else {
        pending.resolve(parsed.result);
      }
    }
  }

  webSocketClose(
    _ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean
  ): void {
    this.rejectAllPending(
      `Local agent disconnected (${code}${reason ? `: ${reason}` : ""})`
    );
  }

  webSocketError(_ws: WebSocket, _error: unknown): void {
    this.rejectAllPending("Local agent WebSocket error");
  }

  private rejectAllPending(message: string): void {
    for (const [id, pending] of this.pendingCalls.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
      this.pendingCalls.delete(id);
    }
  }

  async storeScreenshot(
    id: string,
    viewToken: string,
    mimeType: string,
    data: ArrayBuffer,
    ttlMs: number = MAX_SCREENSHOT_TTL_MS
  ): Promise<{ expiresAt: number }> {
    const clampedTtl = Math.min(Math.max(ttlMs, 1_000), MAX_SCREENSHOT_TTL_MS);
    const expiresAt = Date.now() + clampedTtl;
    const bytes = new Uint8Array(data);

    this.ctx.storage.sql.exec("DELETE FROM screenshot_chunks WHERE id = ?", id);
    this.ctx.storage.sql.exec("DELETE FROM screenshots WHERE id = ?", id);

    this.ctx.storage.sql.exec(
      "INSERT INTO screenshots (id, view_token, mime_type, size, expires_at) VALUES (?, ?, ?, ?, ?)",
      id,
      viewToken,
      mimeType,
      bytes.byteLength,
      expiresAt
    );

    let chunkIndex = 0;
    for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_SIZE_BYTES) {
      const slice = bytes.subarray(
        offset,
        Math.min(offset + CHUNK_SIZE_BYTES, bytes.byteLength)
      );
      this.ctx.storage.sql.exec(
        "INSERT INTO screenshot_chunks (id, chunk_index, data) VALUES (?, ?, ?)",
        id,
        chunkIndex++,
        slice
      );
    }

    const existingAlarm = await this.ctx.storage.getAlarm();
    if (existingAlarm === null || existingAlarm > expiresAt) {
      await this.ctx.storage.setAlarm(expiresAt);
    }

    return { expiresAt };
  }

  getScreenshot(
    id: string,
    viewToken: string
  ): { data: ArrayBuffer; mimeType: string } | null {
    this.purgeExpiredScreenshots();

    const rows = this.ctx.storage.sql
      .exec<{
        view_token: string;
        mime_type: string;
        size: number;
        expires_at: number;
      }>(
        "SELECT view_token, mime_type, size, expires_at FROM screenshots WHERE id = ?",
        id
      )
      .toArray();

    if (rows.length === 0) {
      return null;
    }

    const meta = rows[0];
    if (!constantTimeEqual(viewToken, meta.view_token)) {
      return null;
    }

    const chunkRows = this.ctx.storage.sql
      .exec<{ data: ArrayBuffer }>(
        "SELECT data FROM screenshot_chunks WHERE id = ? ORDER BY chunk_index ASC",
        id
      )
      .toArray();

    const assembled = new Uint8Array(meta.size);
    let offset = 0;
    for (const chunk of chunkRows) {
      const view =
        chunk.data instanceof ArrayBuffer
          ? new Uint8Array(chunk.data)
          : new Uint8Array(chunk.data as ArrayBufferLike);
      assembled.set(view, offset);
      offset += view.byteLength;
    }

    return {
      data: assembled.buffer,
      mimeType: meta.mime_type,
    };
  }

  async alarm(): Promise<void> {
    this.purgeExpiredScreenshots();

    const nextRows = this.ctx.storage.sql
      .exec<{ next_exp: number | null }>(
        "SELECT MIN(expires_at) AS next_exp FROM screenshots"
      )
      .toArray();

    const nextExp = nextRows[0]?.next_exp;
    if (typeof nextExp === "number" && nextExp > Date.now()) {
      await this.ctx.storage.setAlarm(nextExp);
    }
  }

  private purgeExpiredScreenshots(): void {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "DELETE FROM screenshot_chunks WHERE id IN (SELECT id FROM screenshots WHERE expires_at <= ?)",
      now
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM screenshots WHERE expires_at <= ?",
      now
    );
  }
}
