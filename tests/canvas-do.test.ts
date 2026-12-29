import { describe, expect, it } from "vitest";
import { CanvasDO } from "../src/canvas-do";
import { TOTAL_PIXELS } from "../src/palette";

interface FakeTables {
  chunks: Map<number, Uint8Array>;
  pixel_meta: Map<
    number,
    { color: number; payer: string | null; tx: string | null; paid_via: string | null; updated_at: number }
  >;
  stats: Map<string, number>;
  paint_ops: Map<string, number>;
}

function createFakeSqlStorage(tables: FakeTables) {
  let failNextInsert = false;
  return {
    setFailNextInsert(val: boolean) {
      failNextInsert = val;
    },
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const q = query.trim().replace(/\s+/g, " ");
        if (q.startsWith("CREATE TABLE")) {
          return { toArray: () => [] };
        }
        if (q.startsWith("SELECT chunk_id, data FROM chunks")) {
          const rows = Array.from(tables.chunks.entries()).map(([chunk_id, data]) => ({
            chunk_id,
            data: new Uint8Array(data),
          }));
          return { toArray: () => rows };
        }
        if (q.startsWith("SELECT val FROM stats WHERE key = 'total_placed'")) {
          const val = tables.stats.get("total_placed");
          return { toArray: () => (val === undefined ? [] : [{ val }]) };
        }
        if (q.startsWith("SELECT payer, tx, paid_via, updated_at FROM pixel_meta WHERE idx = ?")) {
          const row = tables.pixel_meta.get(Number(bindings[0]));
          return { toArray: () => (row ? [row] : []) };
        }
        if (q.startsWith("SELECT op_key FROM paint_ops WHERE op_key = ?")) {
          const key = String(bindings[0]);
          return { toArray: () => (tables.paint_ops.has(key) ? [{ op_key: key }] : []) };
        }
        if (q.startsWith("INSERT OR REPLACE INTO chunks")) {
          if (failNextInsert) {
            failNextInsert = false;
            throw new Error("Simulated SQLite write failure");
          }
          const chunkId = Number(bindings[0]);
          const data = bindings[1] as Uint8Array;
          tables.chunks.set(chunkId, new Uint8Array(data));
          return { toArray: () => [] };
        }
        if (q.startsWith("INSERT OR REPLACE INTO pixel_meta")) {
          const idx = Number(bindings[0]);
          tables.pixel_meta.set(idx, {
            color: Number(bindings[1]),
            payer: (bindings[2] as string | null) ?? null,
            tx: (bindings[3] as string | null) ?? null,
            paid_via: (bindings[4] as string | null) ?? null,
            updated_at: Number(bindings[5]),
          });
          return { toArray: () => [] };
        }
        if (q.startsWith("INSERT OR REPLACE INTO paint_ops")) {
          tables.paint_ops.set(String(bindings[0]), Number(bindings[1]));
          return { toArray: () => [] };
        }
        if (q.startsWith("DELETE FROM paint_ops")) {
          return { toArray: () => [] };
        }
        if (q.startsWith("INSERT OR REPLACE INTO stats")) {
          tables.stats.set("total_placed", Number(bindings[0]));
          return { toArray: () => [] };
        }
        throw new Error(`Unexpected SQL query in fake storage: ${q}`);
      },
    },
    transactionSync<T>(closure: () => T): T {
      // Snapshot for real rollback semantics on throw.
      const prevChunks = new Map(
        Array.from(tables.chunks.entries()).map(([k, v]) => [k, new Uint8Array(v)])
      );
      const prevMeta = new Map(tables.pixel_meta.entries());
      const prevStats = new Map(tables.stats.entries());
      const prevOps = new Map(tables.paint_ops.entries());
      try {
        return closure();
      } catch (err) {
        tables.chunks = prevChunks;
        tables.pixel_meta = prevMeta;
        tables.stats = prevStats;
        tables.paint_ops = prevOps;
        throw err;
      }
    },
  };
}

function createFakeDoState(tables: FakeTables) {
  const storage = createFakeSqlStorage(tables);
  const sentMessages: string[] = [];
  const fakeWs = {
    send(data: string) {
      sentMessages.push(data);
    },
    close() {
      // noop
    },
  } as unknown as WebSocket;

  const ctx = {
    storage,
    acceptWebSocket() {
      // noop
    },
    getWebSockets() {
      return [fakeWs];
    },
  } as unknown as DurableObjectState;

  return { ctx, storage, sentMessages, fakeWs };
}

function makeTables(): FakeTables {
  return {
    chunks: new Map(),
    pixel_meta: new Map(),
    stats: new Map(),
    paint_ops: new Map(),
  };
}

describe("CanvasDO", () => {
  it("returns a blank 1,000,000-byte snapshot on cold start", async () => {
    const tables = makeTables();
    const { ctx } = createFakeDoState(tables);
    const canvas = new CanvasDO(ctx, {});

    const res = await canvas.fetch(new Request("https://canvas/snapshot"));
    expect(res.status).toBe(200);
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(bytes.byteLength).toBe(TOTAL_PIXELS);
    expect(bytes[0]).toBe(0);
    expect(bytes[999_999]).toBe(0);

    const statsRes = await canvas.fetch(new Request("https://canvas/stats"));
    const stats = (await statsRes.json()) as {
      width: number;
      height: number;
      totalPlaced: number;
      online: number;
    };
    expect(stats).toEqual({
      width: 1000,
      height: 1000,
      totalPlaced: 0,
      online: 1,
    });
  });

  it("persists single and cross-chunk batch paints across DO reloads and broadcasts WS events", async () => {
    const tables = makeTables();
    const first = createFakeDoState(tables);
    const canvas1 = new CanvasDO(first.ctx, {});

    const paintRes = await canvas1.fetch(
      new Request("https://canvas/paint", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pixels: [
            { x: 0, y: 0, c: 20 },
            { x: 99, y: 99, c: 7 },
            { x: 100, y: 100, c: 12 },
            { x: 999, y: 999, c: 31 },
          ],
          payer: "nano_1payer",
          tx: "A".repeat(64),
          paidVia: "x402",
        }),
      })
    );
    expect(paintRes.status).toBe(200);
    // 3 distinct chunks touched: (0,0), (1,1), (9,9)
    expect(tables.chunks.size).toBe(3);
    expect(first.sentMessages.length).toBe(1);
    const wsPayload = JSON.parse(first.sentMessages[0]) as {
      type: string;
      pixels: Array<{ x: number; y: number; c: number }>;
      totalPlaced: number;
    };
    expect(wsPayload.type).toBe("pixels");
    expect(wsPayload.pixels.length).toBe(4);
    expect(wsPayload.totalPlaced).toBe(4);

    // Reload fresh CanvasDO instance from persisted SQLite tables
    const second = createFakeDoState(tables);
    const canvas2 = new CanvasDO(second.ctx, {});
    const snapRes = await canvas2.fetch(new Request("https://canvas/snapshot"));
    const bytes = new Uint8Array(await snapRes.arrayBuffer());
    expect(bytes[0]).toBe(20);
    expect(bytes[99 * 1000 + 99]).toBe(7);
    expect(bytes[100 * 1000 + 100]).toBe(12);
    expect(bytes[999 * 1000 + 999]).toBe(31);

    const pixelRes = await canvas2.fetch(
      new Request("https://canvas/pixel?x=999&y=999")
    );
    const meta = (await pixelRes.json()) as {
      x: number;
      y: number;
      color: number;
      payer: string;
      tx: string;
      paidVia: string;
    };
    expect(meta.color).toBe(31);
    expect(meta.payer).toBe("nano_1payer");
    expect(meta.tx).toBe("A".repeat(64));
    expect(meta.paidVia).toBe("x402");

    // Ping/pong via hibernatable handler
    canvas2.webSocketMessage(second.fakeWs, "ping");
    expect(second.sentMessages.length).toBe(1);
    expect(JSON.parse(second.sentMessages[0])).toEqual({
      type: "pong",
      totalPlaced: 4,
      online: 1,
    });
  });

  it("invalidates cached buffer when transactionSync throws so failed writes do not leak into memory", async () => {
    const tables = makeTables();
    const { ctx, storage } = createFakeDoState(tables);
    const canvas = new CanvasDO(ctx, {});

    storage.setFailNextInsert(true);
    await expect(
      canvas.fetch(
        new Request("https://canvas/paint", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pixels: [{ x: 10, y: 10, c: 9 }],
            paidVia: "x402",
          }),
        })
      )
    ).rejects.toThrow("Simulated SQLite write failure");

    const snapRes = await canvas.fetch(new Request("https://canvas/snapshot"));
    const bytes = new Uint8Array(await snapRes.arrayBuffer());
    expect(bytes[10 * 1000 + 10]).toBe(0);
  });

  it("deduplicates retried /paint calls by idempotencyKey", async () => {
    const tables = makeTables();
    const first = createFakeDoState(tables);
    const canvas = new CanvasDO(first.ctx, {});
    const reqBody = JSON.stringify({
      pixels: [{ x: 1, y: 2, c: 20 }],
      idempotencyKey: "tx-abc-123",
      paidVia: "x402",
    });

    const r1 = await canvas.fetch(
      new Request("https://canvas/paint", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: reqBody,
      })
    );
    expect(r1.status).toBe(200);
    expect(((await r1.json()) as { totalPlaced: number }).totalPlaced).toBe(1);

    const r2 = await canvas.fetch(
      new Request("https://canvas/paint", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: reqBody,
      })
    );
    expect(r2.status).toBe(200);
    const body2 = (await r2.json()) as { totalPlaced: number; deduplicated?: boolean };
    expect(body2.totalPlaced).toBe(1);
    expect(body2.deduplicated).toBe(true);
    expect(first.sentMessages.length).toBe(1);
  });

  it("rejects out-of-bounds GET /pixel, oversized /paint, and non-upgrade GET /ws, and closes WS cleanly", async () => {
    const { ctx } = createFakeDoState(makeTables());
    const canvas = new CanvasDO(ctx, {});
    const badPixel = await canvas.fetch(new Request("https://canvas/pixel?x=1000&y=0"));
    expect(badPixel.status).toBe(400);

    const hugePaint = await canvas.fetch(
      new Request("https://canvas/paint", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pad: "x".repeat(20_000) }),
      })
    );
    expect(hugePaint.status).toBe(413);

    const badWs = await canvas.fetch(new Request("https://canvas/ws"));
    expect(badWs.status).toBe(426);

    let closedCode: number | null = null;
    const mockWs = {
      close(code: number) {
        closedCode = code;
      },
    } as unknown as WebSocket;
    canvas.webSocketError(mockWs);
    expect(closedCode).toBe(1000);
    canvas.webSocketClose(mockWs, 1006, "abnormal");
    expect(closedCode).toBe(1000);
  });
});
