import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  CHUNK_BYTES,
  CHUNK_SIZE,
  CHUNKS_PER_ROW,
  TOTAL_PIXELS,
  isValidPixelCoordParam,
  validatePixelBatch,
  type PixelInput,
} from "./palette";

interface SqlCursor {
  toArray(): Record<string, unknown>[];
}

interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): SqlCursor;
}

interface DurableObjectStorageLike {
  sql: SqlStorageLike;
  transactionSync<T>(closure: () => T): T;
}

interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
}

interface PixelMetaRow {
  payer?: unknown;
  tx?: unknown;
  paid_via?: unknown;
  updated_at?: unknown;
}

/**
 * The first tag stands for one household or server: an IPv4 address, or an IPv6 /64 network.
 * IPv6 addresses get a second tag for their /48 network.
 */
export function clientTags(ip: string | null): string[] {
  if (!ip) return ["ip:unknown"];
  if (!ip.includes(":")) return [`ip:${ip.slice(0, 64)}`];
  const [head, tail] = ip.toLowerCase().split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const after = tail ? tail.split(":").length : 0;
    while (groups.length + after < 8) groups.push("0");
  }
  const network = groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, ""));
  return [`ip:${network.join(":")}`, `site:${network.slice(0, 3).join(":")}`].map((t) => t.slice(0, 64));
}

function toUint8Array(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function chunkIdFor(x: number, y: number): number {
  return Math.floor(y / CHUNK_SIZE) * CHUNKS_PER_ROW + Math.floor(x / CHUNK_SIZE);
}

function extractChunk(buffer: Uint8Array, chunkId: number): Uint8Array {
  const cy = Math.floor(chunkId / CHUNKS_PER_ROW);
  const cx = chunkId % CHUNKS_PER_ROW;
  const out = new Uint8Array(CHUNK_BYTES);
  const startY = cy * CHUNK_SIZE;
  const startX = cx * CHUNK_SIZE;
  for (let dy = 0; dy < CHUNK_SIZE; dy++) {
    const srcOffset = (startY + dy) * CANVAS_WIDTH + startX;
    out.set(buffer.subarray(srcOffset, srcOffset + CHUNK_SIZE), dy * CHUNK_SIZE);
  }
  return out;
}

function blitChunk(buffer: Uint8Array, chunkId: number, chunkData: Uint8Array): void {
  if (chunkData.byteLength !== CHUNK_BYTES) return;
  const cy = Math.floor(chunkId / CHUNKS_PER_ROW);
  const cx = chunkId % CHUNKS_PER_ROW;
  const maxChunkId = CHUNKS_PER_ROW * CHUNKS_PER_ROW;
  if (chunkId < 0 || chunkId >= maxChunkId) return;
  const startY = cy * CHUNK_SIZE;
  const startX = cx * CHUNK_SIZE;
  for (let dy = 0; dy < CHUNK_SIZE; dy++) {
    const srcOffset = dy * CHUNK_SIZE;
    const dstOffset = (startY + dy) * CANVAS_WIDTH + startX;
    buffer.set(chunkData.subarray(srcOffset, srcOffset + CHUNK_SIZE), dstOffset);
  }
}

const MAX_PAINT_BODY_BYTES = 16_384;
const MAX_WEBSOCKETS = 500;
const MAX_WEBSOCKETS_PER_CLIENT = 30;
/** One IPv6 customer can own a whole /48 network, which is 65,536 clients. */
const MAX_WEBSOCKETS_PER_SITE = 100;
/** The page pings every 30 s; browsers may slow that to once a minute in background tabs. */
const WEBSOCKET_IDLE_MS = 180_000;
const PING_THROTTLE_MS = 5_000;
/**
 * Must outlive every payment that may still be used again, or it could paint twice: nano402
 * resumes a payment up to 5 times, each up to 7 days after the last failure.
 */
const PAINT_OP_TTL_SECONDS = 45 * 86_400;
const PRUNE_INTERVAL_SECONDS = 600;
/** Marks an operation key as refunded, so that a delayed paint can no longer use it. */
const CANCELLED_PREFIX = "cancelled:";

export class CanvasDO {
  private readonly ctx: DurableObjectStateLike;
  private pixels: Uint8Array | null = null;
  private totalPlaced = 0;
  private lastPruneAt = 0;
  private readonly lastPingAt = new WeakMap<WebSocket, number>();

  constructor(ctx: DurableObjectState, _env: unknown) {
    this.ctx = ctx as unknown as DurableObjectStateLike;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS chunks (
        chunk_id INTEGER PRIMARY KEY,
        data BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pixel_meta (
        idx INTEGER PRIMARY KEY,
        color INTEGER NOT NULL,
        payer TEXT,
        tx TEXT,
        paid_via TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS stats (
        key TEXT PRIMARY KEY,
        val INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS paint_ops (
        op_key TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_paint_ops_created
        ON paint_ops(created_at DESC);
    `);
  }

  private ensureLoaded(): void {
    if (this.pixels !== null) return;
    const buf = new Uint8Array(TOTAL_PIXELS);
    const rows = this.ctx.storage.sql
      .exec("SELECT chunk_id, data FROM chunks")
      .toArray();
    for (const row of rows) {
      const chunkId = typeof row.chunk_id === "number" ? row.chunk_id : Number(row.chunk_id);
      const data = toUint8Array(row.data);
      if (Number.isInteger(chunkId) && data) {
        blitChunk(buf, chunkId, data);
      }
    }

    const statRows = this.ctx.storage.sql
      .exec("SELECT val FROM stats WHERE key = 'total_placed'")
      .toArray();
    const rawTotal = statRows[0]?.val;
    this.totalPlaced =
      typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal >= 0
        ? Math.floor(rawTotal)
        : 0;
    this.pixels = buf;
  }

  private getOnlineCount(): number {
    try {
      return this.ctx.getWebSockets().length;
    } catch {
      return 0;
    }
  }

  private hasOp(key: string): boolean {
    return (
      this.ctx.storage.sql
        .exec("SELECT op_key FROM paint_ops WHERE op_key = ?", key)
        .toArray().length > 0
    );
  }

  /** Remembers activity in the socket's attachment, which survives hibernation. */
  private markSeen(ws: WebSocket): void {
    try {
      ws.serializeAttachment({ seenAt: Date.now() });
    } catch {
      // Socket already closed.
    }
  }

  /** True when another socket fits under `limit`; closes silent sockets to make room. */
  private hasRoom(limit: number, tag?: string): boolean {
    const sockets = this.ctx.getWebSockets(tag);
    if (sockets.length < limit) return true;
    const oldest = Date.now() - WEBSOCKET_IDLE_MS;
    let open = 0;
    for (const ws of sockets) {
      const seenAt = (ws.deserializeAttachment() as { seenAt?: number } | null)?.seenAt ?? 0;
      if (seenAt >= oldest) {
        open++;
        continue;
      }
      try {
        ws.close(1001, "Idle");
      } catch {
        // Already closed.
      }
    }
    return open < limit;
  }

  private broadcast(payload: Record<string, unknown>): void {
    const serialized = JSON.stringify(payload);
    let sockets: WebSocket[] = [];
    try {
      sockets = this.ctx.getWebSockets();
    } catch {
      return;
    }
    for (const ws of sockets) {
      try {
        ws.send(serialized);
      } catch {
        // Ignore dead sockets; runtime cleans them up.
      }
    }
  }

  private jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/snapshot") {
      this.ensureLoaded();
      // Every paint raises totalPlaced, so it identifies the canvas contents.
      const etag = `W/"${this.totalPlaced}"`;
      const headers = { "Cache-Control": "no-store", ETag: etag };
      if (request.headers.get("If-None-Match") === etag) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(new Uint8Array(this.pixels!), {
        status: 200,
        headers: { ...headers, "Content-Type": "application/octet-stream" },
      });
    }

    if (request.method === "GET" && url.pathname === "/stats") {
      this.ensureLoaded();
      return this.jsonResponse({
        width: CANVAS_WIDTH,
        height: CANVAS_HEIGHT,
        totalPlaced: this.totalPlaced,
        online: this.getOnlineCount(),
      });
    }

    if (request.method === "GET" && url.pathname === "/pixel") {
      const x = isValidPixelCoordParam(url.searchParams.get("x") ?? undefined);
      const y = isValidPixelCoordParam(url.searchParams.get("y") ?? undefined);
      if (x === null || y === null) {
        return this.jsonResponse(
          { error: "Invalid x or y coordinate (expected integers 0..999)" },
          400
        );
      }
      this.ensureLoaded();
      const idx = y * CANVAS_WIDTH + x;
      const rows = this.ctx.storage.sql
        .exec(
          "SELECT payer, tx, paid_via, updated_at FROM pixel_meta WHERE idx = ?",
          idx
        )
        .toArray();
      const meta = rows[0] as PixelMetaRow | undefined;
      return this.jsonResponse({
        x,
        y,
        color: this.pixels![idx],
        payer: typeof meta?.payer === "string" ? meta.payer : null,
        tx: typeof meta?.tx === "string" ? meta.tx : null,
        paidVia: typeof meta?.paid_via === "string" ? meta.paid_via : null,
        updatedAt: typeof meta?.updated_at === "number" ? meta.updated_at : null,
      });
    }

    if (request.method === "GET" && url.pathname === "/op") {
      return this.jsonResponse({ painted: this.hasOp(url.searchParams.get("key") ?? "") });
    }

    // Decides an unclear paint before a refund: it either happened, or it never will.
    if (request.method === "POST" && url.pathname === "/cancel") {
      const key = url.searchParams.get("key") ?? "";
      if (!key || key.length > 128) {
        return this.jsonResponse({ error: "Invalid operation key" }, 400);
      }
      const painted = this.hasOp(key);
      if (!painted) {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO paint_ops (op_key, created_at) VALUES (?, ?)",
          CANCELLED_PREFIX + key,
          Math.floor(Date.now() / 1000)
        );
      }
      this.ensureLoaded();
      return this.jsonResponse({
        painted,
        totalPlaced: this.totalPlaced,
        online: this.getOnlineCount(),
      });
    }

    if (request.method === "POST" && url.pathname === "/paint") {
      const contentLen = Number(request.headers.get("Content-Length") ?? "0");
      if (Number.isFinite(contentLen) && contentLen > MAX_PAINT_BODY_BYTES) {
        return this.jsonResponse({ error: "Payload too large" }, 413);
      }

      let rawBody: string;
      try {
        const readResult = await readUtf8TextWithByteLimit(
          request.body,
          MAX_PAINT_BODY_BYTES
        );
        if (readResult === null) {
          return this.jsonResponse({ error: "Payload too large" }, 413);
        }
        rawBody = readResult;
      } catch {
        return this.jsonResponse({ error: "Invalid request body" }, 400);
      }

      let body: {
        pixels?: unknown;
        payer?: unknown;
        tx?: unknown;
        paidVia?: unknown;
        idempotencyKey?: unknown;
      };
      try {
        const parsed: unknown = JSON.parse(rawBody);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return this.jsonResponse({ error: "Invalid JSON body" }, 400);
        }
        body = parsed as typeof body;
      } catch {
        return this.jsonResponse({ error: "Invalid JSON body" }, 400);
      }

      const validated = validatePixelBatch({ pixels: body.pixels });
      if (!validated.ok) {
        return this.jsonResponse({ error: validated.error }, 400);
      }

      const payer =
        typeof body.payer === "string" && body.payer.length > 0 && body.payer.length <= 128
          ? body.payer
          : null;
      const tx =
        typeof body.tx === "string" && body.tx.length > 0 && body.tx.length <= 128
          ? body.tx
          : null;
      const paidVia =
        body.paidVia === "session" || body.paidVia === "x402" ? body.paidVia : "x402";
      const idempotencyKey =
        typeof body.idempotencyKey === "string" &&
        body.idempotencyKey.length > 0 &&
        body.idempotencyKey.length <= 128
          ? body.idempotencyKey
          : null;
      const updatedAt = Math.floor(Date.now() / 1000);

      this.ensureLoaded();
      const placed: PixelInput[] = validated.pixels;

      // Idempotency guard so retried /paint calls never double-count or double-broadcast.
      if (idempotencyKey) {
        if (this.hasOp(CANCELLED_PREFIX + idempotencyKey)) {
          return this.jsonResponse({ error: "This paint was cancelled and refunded" }, 409);
        }
        if (this.hasOp(idempotencyKey)) {
          return this.jsonResponse({
            placed,
            totalPlaced: this.totalPlaced,
            online: this.getOnlineCount(),
            deduplicated: true,
          });
        }
      }

      const nextTotal = this.totalPlaced + placed.length;

      try {
        this.ctx.storage.transactionSync(() => {
          const touchedChunks = new Set<number>();
          for (const p of placed) {
            const idx = p.y * CANVAS_WIDTH + p.x;
            this.pixels![idx] = p.c;
            touchedChunks.add(chunkIdFor(p.x, p.y));
          }

          for (const chunkId of touchedChunks) {
            const chunkData = extractChunk(this.pixels!, chunkId);
            this.ctx.storage.sql.exec(
              "INSERT OR REPLACE INTO chunks (chunk_id, data) VALUES (?, ?)",
              chunkId,
              chunkData
            );
          }

          for (const p of placed) {
            const idx = p.y * CANVAS_WIDTH + p.x;
            this.ctx.storage.sql.exec(
              "INSERT OR REPLACE INTO pixel_meta (idx, color, payer, tx, paid_via, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
              idx,
              p.c,
              payer,
              tx,
              paidVia,
              updatedAt
            );
          }

          if (idempotencyKey) {
            this.ctx.storage.sql.exec(
              "INSERT OR REPLACE INTO paint_ops (op_key, created_at) VALUES (?, ?)",
              idempotencyKey,
              updatedAt
            );
            // Uses the created_at index, and only now and then, so a paint costs no table scan.
            if (updatedAt - this.lastPruneAt >= PRUNE_INTERVAL_SECONDS) {
              this.ctx.storage.sql.exec(
                "DELETE FROM paint_ops WHERE created_at < ?",
                updatedAt - PAINT_OP_TTL_SECONDS
              );
              this.lastPruneAt = updatedAt;
            }
          }

          this.ctx.storage.sql.exec(
            "INSERT OR REPLACE INTO stats (key, val) VALUES ('total_placed', ?)",
            nextTotal
          );
        });
      } catch (err) {
        // Invalidate in-memory buffer so next request reloads clean state from SQLite.
        this.pixels = null;
        throw err;
      }

      this.totalPlaced = nextTotal;
      const online = this.getOnlineCount();
      this.broadcast({
        type: "pixels",
        pixels: placed,
        totalPlaced: this.totalPlaced,
        online,
      });

      return this.jsonResponse({
        placed,
        totalPlaced: this.totalPlaced,
        online,
      });
    }

    if (request.method === "GET" && url.pathname === "/ws") {
      const upgrade = request.headers.get("Upgrade") ?? "";
      if (upgrade.toLowerCase() !== "websocket") {
        return this.jsonResponse({ error: "Expected WebSocket upgrade" }, 426);
      }

      const tags = clientTags(request.headers.get("CF-Connecting-IP"));
      if (
        !this.hasRoom(MAX_WEBSOCKETS_PER_CLIENT, tags[0]) ||
        (tags[1] !== undefined && !this.hasRoom(MAX_WEBSOCKETS_PER_SITE, tags[1])) ||
        !this.hasRoom(MAX_WEBSOCKETS)
      ) {
        return this.jsonResponse({ error: "Too many concurrent connections" }, 429);
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, tags);
      this.markSeen(server);
      this.ensureLoaded();

      try {
        server.send(
          JSON.stringify({
            type: "hello",
            width: CANVAS_WIDTH,
            height: CANVAS_HEIGHT,
            totalPlaced: this.totalPlaced,
            online: this.getOnlineCount(),
          })
        );
      } catch {
        // Ignore if client immediately closed.
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    return this.jsonResponse({ error: "Not found" }, 404);
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message !== "string" || message.length > 256) return;
    let isPing = message === "ping";
    if (!isPing) {
      try {
        const parsed = JSON.parse(message) as { type?: unknown };
        isPing = parsed?.type === "ping";
      } catch {
        return;
      }
    }
    if (!isPing) return;
    const now = Date.now();
    const prev = this.lastPingAt.get(ws) ?? 0;
    if (now - prev < PING_THROTTLE_MS) return;
    this.lastPingAt.set(ws, now);
    this.markSeen(ws);
    this.ensureLoaded();
    try {
      ws.send(
        JSON.stringify({
          type: "pong",
          totalPlaced: this.totalPlaced,
          online: this.getOnlineCount(),
        })
      );
    } catch {
      // Ignore dead socket.
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    try {
      const safeCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
      ws.close(safeCode, reason);
    } catch {
      // Already closed.
    }
  }

  webSocketError(ws: WebSocket): void {
    try {
      ws.close(1000, "WebSocket error");
    } catch {
      // Already closed.
    }
  }
}

export async function readUtf8TextWithByteLimit(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<string | null> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export function getCanvasStub(
  ns: DurableObjectNamespace,
  name = "global"
): DurableObjectStub {
  const id = ns.idFromName(name);
  return ns.get(id);
}
