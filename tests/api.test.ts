import { describe, expect, it } from "vitest";
import { createNanoPlaceApp, type Bindings } from "../src/index";
import { InMemoryLedgerClient } from "../src/nano402/ledger-do";
import { MockNanoRpcClient } from "../src/nano402/rpc";
import {
  decodePaymentRequired,
  encodeBase64Json,
  rawToXno,
  xnoToRaw,
  type PaymentPayload,
} from "../src/nano402/x402";
import { signChallengeToken } from "../src/nano402/challenge";
import { TOTAL_PIXELS, priceXnoForPixelCount } from "../src/palette";
import { MERCHANT, OTHER_ADDR, seedConfirmedBlock } from "./helpers";

const TEST_SECRET = "test-session-secret-0123456789abcdef";

function createMockCanvasStub() {
  const buf = new Uint8Array(TOTAL_PIXELS);
  const meta = new Map<
    number,
    { payer: string | null; tx: string | null; paidVia: string | null; updatedAt: number }
  >();
  let totalPlaced = 0;
  const ops = new Set<string>();

  return {
    buf,
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/snapshot") {
        return new Response(new Uint8Array(buf), {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      }
      if (url.pathname === "/stats") {
        return Response.json({
          width: 1000,
          height: 1000,
          totalPlaced,
          online: 3,
        });
      }
      if (url.pathname === "/pixel") {
        const x = Number(url.searchParams.get("x"));
        const y = Number(url.searchParams.get("y"));
        const idx = y * 1000 + x;
        const m = meta.get(idx);
        return Response.json({
          x,
          y,
          color: buf[idx],
          payer: m?.payer ?? null,
          tx: m?.tx ?? null,
          paidVia: m?.paidVia ?? null,
          updatedAt: m?.updatedAt ?? null,
        });
      }
      if (url.pathname === "/op") {
        return Response.json({ painted: ops.has(url.searchParams.get("key") ?? "") });
      }
      if (url.pathname === "/paint") {
        const body = (await req.json()) as {
          pixels: Array<{ x: number; y: number; c: number }>;
          payer?: string;
          tx?: string;
          paidVia?: string;
          idempotencyKey?: string;
        };
        if (body.idempotencyKey) ops.add(body.idempotencyKey);
        for (const p of body.pixels) {
          const idx = p.y * 1000 + p.x;
          buf[idx] = p.c;
          meta.set(idx, {
            payer: body.payer ?? null,
            tx: body.tx ?? null,
            paidVia: body.paidVia ?? null,
            updatedAt: 1_750_000_000,
          });
        }
        totalPlaced += body.pixels.length;
        return Response.json({ placed: body.pixels, totalPlaced, online: 3 });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    },
  };
}

function makeEnv(rpcUrl = "https://mock-rpc.local"): Bindings {
  return {
    NANO_RPC_URL: rpcUrl,
    NANO_WS_URL: "wss://ws.nano.to",
    NANO_NETWORK: "nano:mainnet",
    MERCHANT_NANO_ADDRESS: MERCHANT,
    SESSION_SECRET: TEST_SECRET,
    NANO402_AUDIENCE: "nano-place",
    NANO402_LEDGER: {} as DurableObjectNamespace,
    CANVAS_DO: {} as DurableObjectNamespace,
  };
}

function createHarness(fetchImpl?: typeof fetch) {
  const nowSec = 1_750_000_000;
  const rpc = new MockNanoRpcClient();
  const ledger = new InMemoryLedgerClient();
  const canvasStub = createMockCanvasStub();
  const app = createNanoPlaceApp({
    rpcClient: rpc,
    ledger,
    canvasStub,
    fetchImpl,
    nowSeconds: () => nowSec,
  });
  return { app, rpc, ledger, canvasStub, nowSec, env: makeEnv() };
}

/** Header proving that the caller holds a challenge for exactly this amount. */
async function challengeHeader(amountRaw: string, iat: number): Promise<Record<string, string>> {
  const token = await signChallengeToken(
    {
      cid: "test-challenge",
      r: "POST /api/pixels",
      p: MERCHANT,
      a: amountRaw,
      n: "nano:mainnet",
      iat,
      exp: iat + 120,
      ex: true,
      aud: "nano-place",
    },
    TEST_SECRET
  );
  return { "X-Nano402-Challenge": token };
}

describe("NanoPlace API", () => {
  it("computes exact decimal prices without float drift", () => {
    expect(priceXnoForPixelCount(1)).toBe("0.0001");
    expect(priceXnoForPixelCount(3)).toBe("0.0003");
    expect(priceXnoForPixelCount(10)).toBe("0.0010");
    expect(priceXnoForPixelCount(25)).toBe("0.0025");
  });

  it("serves /health, /api/canvas (1M bytes), /api/stats, and validates /api/pixel", async () => {
    const { app, env } = createHarness();

    const health = await app.request("/health", {}, env);
    expect(health.status).toBe(200);
    expect((await health.json()) as { width: number }).toMatchObject({
      ok: true,
      width: 1000,
      height: 1000,
      pricePerPixelXno: "0.0001",
      maxBatchPixels: 25,
    });

    const snap = await app.request("/api/canvas", {}, env);
    expect(snap.status).toBe(200);
    expect((await snap.arrayBuffer()).byteLength).toBe(TOTAL_PIXELS);

    const stats = await app.request("/api/stats", {}, env);
    expect(stats.status).toBe(200);
    expect((await stats.json()) as { online: number }).toMatchObject({
      width: 1000,
      height: 1000,
      totalPlaced: 0,
      online: 3,
    });

    const badPixel = await app.request("/api/pixel?x=1000&y=5", {}, env);
    expect(badPixel.status).toBe(400);
  });

  it("validates coordinates, colors, and batch caps BEFORE issuing 402", async () => {
    const { app, env } = createHarness();
    const badPayloads = [
      {},
      { x: -1, y: 0, c: 1 },
      { x: 1000, y: 0, c: 1 },
      { x: 1.5, y: 0, c: 1 },
      { x: 0, y: 0, c: 32 },
      { pixels: [] },
      {
        pixels: Array.from({ length: 26 }, (_, i) => ({ x: i, y: 0, c: 1 })),
      },
      // Duplicate coordinates exceeding 25 before dedup must still be rejected
      {
        pixels: Array.from({ length: 26 }, () => ({ x: 5, y: 5, c: 1 })),
      },
    ];

    for (const payload of badPayloads) {
      const res = await app.request(
        "/api/pixels",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
        env
      );
      expect(res.status).toBe(400);
    }
  });

  it("blocks underpayment: rejects a 1-pixel 402 challenge submitted with a 5-pixel batch body", async () => {
    const { app, rpc, nowSec, env } = createHarness();

    // Step 1: Request challenge for 1 pixel (0.0001 XNO + unique offset)
    const chalRes = await app.request(
      "/api/pixels",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ x: 10, y: 10, c: 20 }),
      },
      env
    );
    expect(chalRes.status).toBe(402);
    const decoded = decodePaymentRequired(chalRes.headers.get("PAYMENT-REQUIRED")!);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    const req1 = decoded.value.accepts[0];
    expect(BigInt(req1.amount)).toBeGreaterThanOrEqual(xnoToRaw("0.0001"));
    expect(BigInt(req1.amount)).toBeLessThan(xnoToRaw("0.0002"));

    // Step 2: Seed valid payment for that 1-pixel amount
    const txHash = seedConfirmedBlock(rpc, req1.amount, nowSec);

    const paymentPayload: PaymentPayload = {
      x402Version: 2,
      accepted: req1,
      payload: {
        hash: txHash,
        challengeId: req1.extra?.challengeId as string,
      },
      resource: decoded.value.resource,
    };

    // Step 3: Attempt to submit that 1-pixel payment for 5 pixels!
    const attackRes = await app.request(
      "/api/pixels",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "PAYMENT-SIGNATURE": encodeBase64Json(paymentPayload),
        },
        body: JSON.stringify({
          pixels: [
            { x: 10, y: 10, c: 20 },
            { x: 11, y: 10, c: 20 },
            { x: 12, y: 10, c: 20 },
            { x: 13, y: 10, c: 20 },
            { x: 14, y: 10, c: 20 },
          ],
        }),
      },
      env
    );
    expect(attackRes.status).toBe(402);
    const err = (await attackRes.json()) as { code?: string };
    expect(err.code).toBe("INSUFFICIENT_AMOUNT");
  });

  it("deduplicates repeated coordinates (charges once and keeps last color) and prevents replay", async () => {
    const { app, rpc, canvasStub, nowSec, env } = createHarness();
    const body = JSON.stringify({
      pixels: [
        { x: 5, y: 5, c: 2 },
        { x: 5, y: 5, c: 20 },
      ],
    });

    const chalRes = await app.request(
      "/api/pixels",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      },
      env
    );
    expect(chalRes.status).toBe(402);
    const decoded = decodePaymentRequired(chalRes.headers.get("PAYMENT-REQUIRED")!);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    const accepted = decoded.value.accepts[0];
    // Charged for 1 pixel (0.0001 XNO + small unique offset)
    expect(BigInt(accepted.amount)).toBeGreaterThanOrEqual(xnoToRaw("0.0001"));
    expect(BigInt(accepted.amount)).toBeLessThan(xnoToRaw("0.0002"));

    const txHash = seedConfirmedBlock(rpc, accepted.amount, nowSec);

    const payload: PaymentPayload = {
      x402Version: 2,
      accepted,
      payload: {
        hash: txHash,
        challengeId: accepted.extra?.challengeId as string,
      },
      resource: decoded.value.resource,
    };

    const paidRes = await app.request(
      "/api/pixels",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "PAYMENT-SIGNATURE": encodeBase64Json(payload),
        },
        body,
      },
      env
    );
    expect(paidRes.status).toBe(201);
    expect(canvasStub.buf[5 * 1000 + 5]).toBe(20);

    // Replay with exact same proof must fail (409)
    const replayRes = await app.request(
      "/api/pixels",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "PAYMENT-SIGNATURE": encodeBase64Json(payload),
        },
        body,
      },
      env
    );
    expect(replayRes.status).toBe(409);
  });

  it("supports prepaid session top-up and instant debit for single and batch paints", async () => {
    const { app, rpc, canvasStub, nowSec, env } = createHarness();

    // 1. Create top-up intent for 0.001 XNO (10 pixels)
    const intentRes = await app.request(
      "/api/sessions/topup/intent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountXno: "0.001" }),
      },
      env
    );
    expect(intentRes.status).toBe(200);
    const intent = (await intentRes.json()) as {
      intentToken: string;
      amountRaw: string;
      amountXno: string;
    };
    // Unique down to single raw, so the amount cannot be guessed
    expect(BigInt(intent.amountRaw) % 10n ** 15n).not.toBe(0n);

    // 2. Fund session
    const topupHash = seedConfirmedBlock(rpc, intent.amountRaw, nowSec);
    const topupRes = await app.request(
      "/api/sessions/topup",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hash: topupHash,
          intentToken: intent.intentToken,
        }),
      },
      env
    );
    expect(topupRes.status).toBe(200);
    const session = (await topupRes.json()) as {
      token: string;
      balanceRaw: string;
    };

    // 3. Paint 1 pixel instantly
    const paint1 = await app.request(
      "/api/pixels",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({ x: 500, y: 500, c: 20 }),
      },
      env
    );
    expect(paint1.status).toBe(201);
    expect(canvasStub.buf[500 * 1000 + 500]).toBe(20);
    const balAfter1 = BigInt(paint1.headers.get("X-Nano402-Balance-Raw")!);
    expect(balAfter1).toBe(BigInt(session.balanceRaw) - xnoToRaw("0.0001"));

    // 4. Paint 4 pixels in one batch instantly
    const paint4 = await app.request(
      "/api/pixels",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({
          pixels: [
            { x: 501, y: 500, c: 10 },
            { x: 502, y: 500, c: 10 },
            { x: 503, y: 500, c: 10 },
            { x: 504, y: 500, c: 10 },
          ],
        }),
      },
      env
    );
    expect(paint4.status).toBe(201);
    const balAfter4 = BigInt(paint4.headers.get("X-Nano402-Balance-Raw")!);
    expect(balAfter4).toBe(balAfter1 - xnoToRaw("0.0004"));
    expect(Number(rawToXno(balAfter4))).toBeGreaterThanOrEqual(0.0005);
  });

  it("enforces merchant-only QR generation", async () => {
    const { app, env } = createHarness();
    const okQr = await app.request(
      `/api/qr?uri=${encodeURIComponent(`nano:${MERCHANT}?amount=100000000000000000000000000`)}`,
      {},
      env
    );
    expect(okQr.status).toBe(200);
    expect(okQr.headers.get("Content-Type")).toContain("image/svg+xml");
    expect(okQr.headers.get("Content-Security-Policy")).toContain("sandbox");

    const badQr = await app.request(
      `/api/qr?uri=${encodeURIComponent(`nano:${OTHER_ADDR}?amount=100`)}`,
      {},
      env
    );
    expect(badQr.status).toBe(400);
  });

  it("validates /api/check-payment and finds unredeemed matching receivable while skipping claimed blocks", async () => {
    const claimedHash = "D".repeat(64);
    const freshHash = "E".repeat(64);
    const targetAmount = xnoToRaw("0.000105").toString();

    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action?: string;
        hash?: string;
      };
      if (body.action === "receivable") {
        return Response.json({
          blocks: {
            [claimedHash]: { amount: targetAmount },
            [freshHash]: { amount: targetAmount },
          },
        });
      }
      if (body.action === "block_info") {
        return Response.json({
          local_timestamp: "1750000000",
        });
      }
      return Response.json({ history: [] });
    };

    const { app, ledger, env } = createHarness(mockFetch);
    await ledger.redeem({
      hash: claimedHash,
      requireChallenge: false,
      nowSeconds: 1_750_000_000,
    });

    const noChallenge = await app.request(`/api/check-payment?amount=${targetAmount}`, {}, env);
    expect(noChallenge.status).toBe(401);

    const foundRes = await app.request(
      "/api/check-payment",
      { headers: await challengeHeader(targetAmount, 1_749_999_960) },
      env
    );
    expect(foundRes.status).toBe(200);
    expect(await foundRes.json()).toEqual({ found: true, hash: freshHash });
  });

  it("fails closed when receivable block_info has missing local_timestamp and resolves recent account_history receive link", async () => {
    const staleMissingTsHash = "2".repeat(64);
    const receiveHash = "3".repeat(64);
    const linkedSendHash = "4".repeat(64);
    const targetAmount = xnoToRaw("0.000107").toString();

    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action?: string;
        hash?: string;
      };
      if (body.action === "receivable") {
        return Response.json({
          blocks: {
            [staleMissingTsHash]: { amount: targetAmount },
          },
        });
      }
      if (body.action === "block_info" && body.hash === staleMissingTsHash) {
        return Response.json({ confirmed: "true" });
      }
      if (body.action === "account_history") {
        return Response.json({
          history: [
            {
              type: "receive",
              amount: targetAmount,
              local_timestamp: "1750000000",
              hash: receiveHash,
            },
          ],
        });
      }
      if (body.action === "block_info" && body.hash === receiveHash) {
        return Response.json({
          contents: { link: linkedSendHash },
        });
      }
      return Response.json({});
    };

    const { app, env } = createHarness(mockFetch);
    const res = await app.request(
      "/api/check-payment",
      { headers: await challengeHeader(targetAmount, 1_749_999_960) },
      env
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ found: true, hash: linkedSendHash });
  });

  it("rejects oversized POST /api/pixels bodies with 413 and sets nosniff on API responses", async () => {
    const { app, env } = createHarness();
    const health = await app.request("/api/stats", {}, env);
    expect(health.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const huge = JSON.stringify({ pad: "x".repeat(20_000) });
    const res = await app.request(
      "/api/pixels",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: huge,
      },
      env
    );
    expect(res.status).toBe(413);
  });

  it("bypasses CORS on /api/ws and rejects cross-origin WebSocket upgrades", async () => {
    const nowSec = 1_750_000_000;
    const rpc = new MockNanoRpcClient();
    const ledger = new InMemoryLedgerClient();
    const rawWsSentinel = new Response("ws-ok", { status: 200 });
    const app = createNanoPlaceApp({
      rpcClient: rpc,
      ledger,
      nowSeconds: () => nowSec,
      canvasStub: {
        async fetch() {
          return rawWsSentinel;
        },
      },
    });
    const env = makeEnv();

    const crossOrigin = await app.request(
      "https://nano-place.test/api/ws",
      {
        headers: {
          Upgrade: "websocket",
          Origin: "https://evil.example",
        },
      },
      env
    );
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const localhostAgainstProd = await app.request(
      "https://nano-place.test/api/ws",
      {
        headers: {
          Upgrade: "websocket",
          Origin: "http://localhost:3000",
        },
      },
      env
    );
    expect(localhostAgainstProd.status).toBe(403);

    const sameOrigin = await app.request(
      "https://nano-place.test/api/ws",
      {
        headers: {
          Upgrade: "websocket",
          Origin: "https://nano-place.test",
        },
      },
      env
    );
    // Proves Hono cors() did NOT clone or attach Access-Control-Allow-Origin to the WS Response.
    expect(sameOrigin).toBe(rawWsSentinel);
    expect(sameOrigin.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("refunds prepaid session when CanvasDO /paint fails all retries", async () => {
    const nowSec = 1_750_000_000;
    const rpc = new MockNanoRpcClient();
    const ledger = new InMemoryLedgerClient();
    const app = createNanoPlaceApp({
      rpcClient: rpc,
      ledger,
      nowSeconds: () => nowSec,
      canvasStub: {
        async fetch() {
          return Response.json({ error: "DO overloaded" }, { status: 500 });
        },
      },
    });
    const env = makeEnv();

    const intentRes = await app.request(
      "/api/sessions/topup/intent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountXno: "0.001" }),
      },
      env
    );
    const intent = (await intentRes.json()) as {
      intentToken: string;
      amountRaw: string;
    };
    const topupHash = seedConfirmedBlock(rpc, intent.amountRaw, nowSec);
    const topupRes = await app.request(
      "/api/sessions/topup",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hash: topupHash, intentToken: intent.intentToken }),
      },
      env
    );
    const session = (await topupRes.json()) as { token: string; balanceRaw: string };

    const failPaint = await app.request(
      "/api/pixels",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({ x: 1, y: 1, c: 20 }),
      },
      env
    );
    // Not a 5xx: nano402 would give the money back a second time
    expect(failPaint.status).toBe(424);
    const body = (await failPaint.json()) as { refunded: boolean };
    expect(body.refunded).toBe(true);
    expect(failPaint.headers.get("X-Nano402-Balance-Raw")).toBe(session.balanceRaw);
  });

  it("succeeds on retry after transient CanvasDO /paint failure and caps /api/check-payment lookups", async () => {
    const nowSec = 1_750_000_000;
    const rpc = new MockNanoRpcClient();
    const ledger = new InMemoryLedgerClient();
    let paintCalls = 0;
    const app = createNanoPlaceApp({
      rpcClient: rpc,
      ledger,
      nowSeconds: () => nowSec,
      canvasStub: {
        async fetch() {
          paintCalls++;
          if (paintCalls === 1) {
            return Response.json({ error: "transient" }, { status: 503 });
          }
          return Response.json({
            placed: [{ x: 2, y: 3, c: 20 }],
            totalPlaced: 1,
            online: 1,
          });
        },
      },
    });
    const env = makeEnv();

    const intentRes = await app.request(
      "/api/sessions/topup/intent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountXno: "0.001" }),
      },
      env
    );
    const intent = (await intentRes.json()) as { intentToken: string; amountRaw: string };
    const topupHash = seedConfirmedBlock(rpc, intent.amountRaw, nowSec);
    const topupRes = await app.request(
      "/api/sessions/topup",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hash: topupHash, intentToken: intent.intentToken }),
      },
      env
    );
    const session = (await topupRes.json()) as { token: string };
    const paintOk = await app.request(
      "/api/pixels",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({ x: 2, y: 3, c: 20 }),
      },
      env
    );
    expect(paintOk.status).toBe(201);
    expect(paintCalls).toBe(2);

    // Check /api/check-payment caps block_info lookups at 3 and ignores the caller's since
    let blockInfoCalls = 0;
    const targetAmount = xnoToRaw("0.000109").toString();
    const manyBlocks: Record<string, { amount: string }> = {};
    for (let i = 0; i < 15; i++) {
      manyBlocks[i.toString(16).padStart(64, "a")] = { amount: targetAmount };
    }
    const cappedApp = createNanoPlaceApp({
      rpcClient: rpc,
      ledger,
      nowSeconds: () => nowSec,
      fetchImpl: async (_input, init) => {
        const reqBody = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
        if (reqBody.action === "receivable") {
          return Response.json({ blocks: manyBlocks });
        }
        if (reqBody.action === "block_info") {
          blockInfoCalls++;
          // Stale timestamp (older than the challenge)
          return Response.json({ confirmed: "true", local_timestamp: String(nowSec - 900) });
        }
        return Response.json({ history: [] });
      },
    });
    const capRes = await cappedApp.request(
      "/api/check-payment?since=0",
      { headers: await challengeHeader(targetAmount, nowSec) },
      env
    );
    expect(capRes.status).toBe(200);
    expect(await capRes.json()).toEqual({ found: false });
    expect(blockInfoCalls).toBe(3);
  });
});
