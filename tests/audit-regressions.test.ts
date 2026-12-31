import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasDO } from "../src/canvas-do";
import { signSessionToken } from "../src/nano402/session";
import { xnoToRaw } from "../src/nano402/x402";
import { createApp, createCanvas, NOW, SECRET } from "./app-harness";
import { PAYER, seedConfirmedBlock } from "./helpers";

afterEach(() => vi.unstubAllGlobals());

describe("P1: a payment belongs to whoever holds its invoice", () => {
  it("uses unguessable amounts for pixels and top-ups", async () => {
    const h = createApp();
    const { amount } = await h.challenge();
    expect(BigInt(amount) % 10n ** 15n).not.toBe(0n);
    const res = await h.app.request(
      "/api/sessions/topup/intent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountXno: "0.001" }),
      },
      h.env
    );
    const intent = (await res.json()) as { amountRaw: string; nanoUri: string };
    expect(BigInt(intent.amountRaw) % 10n ** 15n).not.toBe(0n);
    expect(intent.nanoUri).toContain(`amount=${intent.amountRaw}`);
  });

  it("tells a payment's hash only to the holder of its challenge", async () => {
    let victimAmount = "";
    const hash = "E".repeat(64);
    const h = createApp({
      fetchImpl: async (_url, init) => {
        const { action } = JSON.parse(String(init?.body)) as { action: string };
        if (action === "receivable") return Response.json({ blocks: { [hash]: { amount: victimAmount } } });
        if (action === "block_info") return Response.json({ confirmed: "true", local_timestamp: String(NOW) });
        return Response.json({ history: [] });
      },
    });
    const victim = await h.challenge();
    const attacker = await h.challenge();
    victimAmount = victim.amount;
    const check = (headers: Record<string, string>) =>
      h.app.request(`/api/check-payment?amount=${victimAmount}&since=${NOW}`, { headers }, h.env);

    const anonymous = await check({});
    expect(anonymous.status).toBe(401);
    expect(await anonymous.text()).not.toContain(hash);
    expect(await (await check({ "X-Nano402-Challenge": attacker.token })).json()).toEqual({ found: false });
    expect(await (await check({ "X-Nano402-Challenge": victim.token })).json()).toEqual({ found: true, hash });
  });
});

describe("P2: paid but not painted", () => {
  it("paints once when the same proof is sent again after an outage", async () => {
    const h = createApp();
    const { amount, proof } = await h.challenge();
    const headers = proof(seedConfirmedBlock(h.rpc, amount, NOW));
    h.state.down = true;
    expect((await h.paint(headers)).status).toBe(503);
    expect((await h.paint(headers)).status).toBe(503);

    // The challenge has expired meanwhile, but the payment was made in time.
    h.state.down = false;
    h.state.now = NOW + 1800;
    const again = await h.paint(headers);
    expect(again.status).toBe(201);
    expect(((await again.json()) as { payment: { payer: string } }).payment.payer).toBe(PAYER);
    expect(await h.pixel(1)).toBe(20);

    expect((await h.paint(headers, 2)).status).toBe(409);
    expect(await h.pixel(2)).toBe(0);
  });

  it("does not let another challenge resume the payment", async () => {
    const h = createApp();
    const victim = await h.challenge();
    const attacker = await h.challenge();
    const hash = seedConfirmedBlock(h.rpc, victim.amount, NOW);
    h.state.down = true;
    await h.paint(victim.proof(hash));
    h.state.down = false;
    expect((await h.paint(attacker.proof(hash), 5)).status).toBeGreaterThanOrEqual(400);
    expect(await h.pixel(5)).toBe(0);
    expect((await h.paint(victim.proof(hash))).status).toBe(201);
  });
});

describe("P3: WebSocket limits", () => {
  class FakeSocket {
    attachment: unknown = null;
    closed = false;
    send() {}
    close() {
      this.closed = true;
    }
    serializeAttachment(value: unknown) {
      this.attachment = value;
    }
    deserializeAttachment() {
      return this.attachment;
    }
  }
  const stubRuntime = () => {
    vi.stubGlobal(
      "WebSocketPair",
      class {
        0 = new FakeSocket();
        1 = new FakeSocket();
      }
    );
    const NodeResponse = Response;
    // Node refuses to build a 101 response, workerd does not.
    vi.stubGlobal(
      "Response",
      class extends NodeResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          super(body, init?.status === 101 ? { ...init, status: 200 } : init);
        }
      }
    );
  };
  const connect = async (canvas: CanvasDO, ip: string) =>
    (
      await canvas.fetch(
        new Request("https://canvas/ws", { headers: { Upgrade: "websocket", "CF-Connecting-IP": ip } })
      )
    ).status;

  it("caps sockets per client, so that one client cannot use them all", async () => {
    stubRuntime();
    const { canvas } = createCanvas();
    // Several people can share one address, so this is more than one person needs.
    for (let i = 0; i < 30; i++) expect(await connect(canvas, "2001:db8:1:2::1")).toBe(200);
    expect(await connect(canvas, "2001:db8:1:2:ffff::9")).toBe(429);
    expect(await connect(canvas, "2001:db8:1:3::1")).toBe(200);
    expect(await connect(canvas, "198.51.100.7")).toBe(200);
  });

  it("caps sockets per IPv6 /48, which one customer can own", async () => {
    stubRuntime();
    const { canvas } = createCanvas();
    for (let i = 0; i < 100; i++) expect(await connect(canvas, `2001:db8:1:${i.toString(16)}::1`)).toBe(200);
    expect(await connect(canvas, "2001:db8:1:ffff::1")).toBe(429);
    expect(await connect(canvas, "2001:db8:2::1")).toBe(200);
    expect(await connect(canvas, "198.51.100.7")).toBe(200);
  });

  it("closes silent sockets to make room", async () => {
    stubRuntime();
    const silent = Array.from({ length: 500 }, () => new FakeSocket());
    silent[0].attachment = { seenAt: Date.now() };
    const { canvas } = createCanvas(silent);
    expect(await connect(canvas, "198.51.100.7")).toBe(200);
    expect(silent[0].closed).toBe(false);
    expect(silent[1].closed).toBe(true);
  });

  it("refuses upgrades without an Origin header", async () => {
    const h = createApp();
    const res = await h.app.request(
      "https://nano-place.test/api/ws",
      { headers: { Upgrade: "websocket" } },
      h.env
    );
    expect(res.status).toBe(403);
  });
});

describe("P4: prepaid balance outlives a day", () => {
  it("issues 30-day session tokens", async () => {
    const h = createApp();
    const res = await h.app.request("/api/sessions/topup", {}, h.env);
    expect(((await res.json()) as { sessionTtlSeconds: number }).sessionTtlSeconds).toBe(30 * 86_400);
  });

  it("renews a token in time and drops it only when the server rejects it", async () => {
    const { renewSession, sessionExpiry, shouldRenewSession } = await import("../src/web/session-renewal");
    const token = await signSessionToken("session-1", SECRET, { ttlSeconds: 1000, nowSeconds: NOW });
    expect(sessionExpiry(token)).toBe(NOW + 1000);
    expect(shouldRenewSession(token, NOW + 400)).toBe(false);
    expect(shouldRenewSession(token, NOW + 600)).toBe(true);
    const answer = (status: number, body: unknown) => async () => Response.json(body, { status });
    expect(await renewSession(token, answer(200, { token: "new", balanceRaw: "5" }))).toEqual({
      status: "renewed",
      token: "new",
      balanceRaw: "5",
    });
    expect((await renewSession(token, answer(401, {}))).status).toBe("rejected");
    expect((await renewSession(token, answer(404, {}))).status).toBe("unavailable");
    expect((await renewSession(token, answer(503, {}))).status).toBe("unavailable");
  });
});

describe("P5: cheap requests stay cheap", () => {
  it("copies the canvas out of the Durable Object only when it changed", async () => {
    const h = createApp();
    const get = (headers: Record<string, string> = {}) => h.app.request("/api/canvas", { headers }, h.env);
    const first = await get();
    expect((await first.arrayBuffer()).byteLength).toBe(1_000_000);
    expect((await (await get()).arrayBuffer()).byteLength).toBe(1_000_000);
    expect(h.state.snapshotBytes).toBe(1_000_000);
    expect((await get({ "If-None-Match": first.headers.get("ETag")! })).status).toBe(304);

    const { amount, proof } = await h.challenge();
    expect((await h.paint(proof(seedConfirmedBlock(h.rpc, amount, NOW)))).status).toBe(201);
    const changed = await get({ "If-None-Match": first.headers.get("ETag")! });
    expect(changed.status).toBe(200);
    expect(new Uint8Array(await changed.arrayBuffer())[1001]).toBe(20);
  });
});

describe("P6: pruning and refunds", () => {
  const paintOnce = (canvas: CanvasDO, idempotencyKey: string) =>
    canvas.fetch(
      new Request("https://canvas/paint", {
        method: "POST",
        body: JSON.stringify({ pixels: [{ x: 1, y: 1, c: 3 }], idempotencyKey }),
      })
    );

  it("prunes old operations by index, not on every paint", async () => {
    const { canvas, ops, queries } = createCanvas();
    ops.set("old", 1);
    for (let i = 0; i < 5; i++) await paintOnce(canvas, `key-${i}`);
    const deletes = queries.filter((q) => q.startsWith("DELETE"));
    expect(deletes).toEqual(["DELETE FROM paint_ops WHERE created_at < ?"]);
    expect([...ops.keys()]).toEqual(["key-0", "key-1", "key-2", "key-3", "key-4"]);
  });

  it("never paints an operation after it was cancelled", async () => {
    const { canvas } = createCanvas();
    const cancel = await canvas.fetch(new Request("https://canvas/cancel?key=late", { method: "POST" }));
    expect(((await cancel.json()) as { painted: boolean }).painted).toBe(false);
    expect((await paintOnce(canvas, "late")).status).toBe(409);
  });

  it("does not refund a session whose pixel was painted but whose reply was lost", async () => {
    const h = createApp();
    await h.ledger.credit("session-1", xnoToRaw("0.001").toString());
    const token = await signSessionToken("session-1", SECRET, { ttlSeconds: 1000, nowSeconds: NOW });
    h.state.loseReplies = true;
    const res = await h.paint({ Authorization: `Bearer ${token}` });
    expect(await h.pixel(1)).toBe(20);
    expect(res.status).toBe(201);
    expect((await h.ledger.balance("session-1")).balanceRaw).toBe(xnoToRaw("0.0009").toString());
  });

  it("refunds exactly once when nothing was painted", async () => {
    const h = createApp();
    await h.ledger.credit("session-1", xnoToRaw("0.001").toString());
    const token = await signSessionToken("session-1", SECRET, { ttlSeconds: 1000, nowSeconds: NOW });
    h.state.down = true;
    const res = await h.paint({ Authorization: `Bearer ${token}` });
    expect(res.status).toBe(424);
    expect((await h.ledger.balance("session-1")).balanceRaw).toBe(xnoToRaw("0.001").toString());
  });
});
