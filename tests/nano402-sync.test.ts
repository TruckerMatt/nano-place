import { afterEach, describe, expect, it, vi } from "vitest";
import { createDurableObjectLedgerClient, Nano402Ledger, type LedgerClient } from "../src/nano402/ledger-do";
import { signSessionToken } from "../src/nano402/session";
import { xnoToRaw } from "../src/nano402/x402";
import { createApp, NOW, SECRET, toFirstReleaseToken } from "./app-harness";
import { seedConfirmedBlock } from "./helpers";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const PRICE = xnoToRaw("0.0001");
const START = xnoToRaw("0.001");

async function sessionApp() {
  const h = createApp();
  await h.ledger.credit("session-1", START.toString());
  const token = await signSessionToken("session-1", SECRET, { ttlSeconds: 1000, nowSeconds: NOW });
  const realCredit = h.ledger.credit.bind(h.ledger);
  const credit = vi.spyOn(h.ledger, "credit");
  const balance = async () => BigInt((await h.ledger.balance("session-1")).balanceRaw);
  return { ...h, realCredit, credit, balance, auth: { Authorization: `Bearer ${token}` } };
}

describe("nano402's refunds and nano-place's refunds together", () => {
  it("refund a failed session paint once", async () => {
    const h = await sessionApp();
    h.state.down = true;
    expect((await h.paint(h.auth)).status).toBe(424);
    expect(h.credit).toHaveBeenCalledTimes(1);
    expect(await h.balance()).toBe(START);
  });

  it("do not refund twice when only the reply to the refund is lost", async () => {
    const h = await sessionApp();
    h.state.down = true;
    h.credit.mockImplementation(async (...args) => {
      await h.realCredit(...args);
      throw new Error("reply lost");
    });
    const res = await h.paint(h.auth);
    expect(res.status).toBe(424);
    expect(await res.json()).toMatchObject({ refunded: false });
    expect(await h.balance()).toBe(START);
  });

  it("repeat a refund whose first reply was lost, without paying twice", async () => {
    const h = await sessionApp();
    h.state.down = true;
    h.credit.mockImplementationOnce(async (...args) => {
      await h.realCredit(...args);
      throw new Error("reply lost");
    });
    expect(await (await h.paint(h.auth)).json()).toMatchObject({ refunded: true });
    expect(h.credit).toHaveBeenCalledTimes(2);
    expect(await h.balance()).toBe(START);
  });

  it("do not refund a painted pixel whose replies cannot be read", async () => {
    const h = await sessionApp();
    h.state.breakReplies = true;
    expect((await h.paint(h.auth)).status).toBe(201);
    expect(await h.pixel(1)).toBe(20);
    expect(h.credit).not.toHaveBeenCalled();
    expect(await h.balance()).toBe(START - PRICE);
  });

  it("ask the canvas again before refunding when the first question fails", async () => {
    const h = await sessionApp();
    h.state.loseReplies = true;
    h.state.failCancels = 2;
    expect((await h.paint(h.auth)).status).toBe(201);
    expect(h.credit).not.toHaveBeenCalled();
  });
});

describe("nano402's resume and nano-place's resume together", () => {
  // With a secret nano-place resumes first; without one only nano402 can.
  for (const secret of [SECRET, null]) {
    const name = secret ? "signed challenges" : "stored challenges";

    it(`paint once after an outage (${name})`, async () => {
      const h = createApp({ secret });
      const { amount, proof } = await h.challenge();
      const headers = proof(seedConfirmedBlock(h.rpc, amount, NOW));
      h.state.down = true;
      expect((await h.paint(headers)).status).toBe(503);
      h.state.down = false;
      expect((await h.paint(headers)).status).toBe(201);
      for (const x of [2, 3]) {
        expect((await h.paint(headers, x)).status).toBe(409);
        expect(await h.pixel(x)).toBe(0);
      }
      expect(await h.pixel(1)).toBe(20);
    });

    it(`do not paint again when only the replies were lost (${name})`, async () => {
      const h = createApp({ secret });
      const { amount, proof } = await h.challenge();
      const headers = proof(seedConfirmedBlock(h.rpc, amount, NOW));
      h.state.loseReplies = true;
      // nano402 records this as failed although the pixel was painted.
      expect((await h.paint(headers)).status).toBe(503);
      h.state.loseReplies = false;
      const again = await h.paint(headers, 2);
      expect(again.status).toBe(409);
      expect(again.headers.get("PAYMENT-RESPONSE")).toBeNull();
      expect(await h.pixel(1)).toBe(20);
      expect(await h.pixel(2)).toBe(0);
    });

    it(`paint once when the same payment is retried at the same time (${name})`, async () => {
      const h = createApp({ secret });
      const { amount, proof } = await h.challenge();
      const headers = proof(seedConfirmedBlock(h.rpc, amount, NOW));
      h.state.down = true;
      await h.paint(headers);
      h.state.down = false;
      const xs = [1, 2, 3, 4];
      const results = await Promise.all(xs.map((x) => h.paint(headers, x)));
      expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
      const colors = await Promise.all(xs.map((x) => h.pixel(x)));
      expect(colors.filter((c) => c === 20)).toHaveLength(1);
    });
  }

  it("still paint when the server stopped before nano402 could record the failure", async () => {
    const h = createApp();
    vi.spyOn(h.ledger, "markRedemptionFailed").mockRejectedValue(new Error("stopped"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { amount, proof } = await h.challenge();
    const headers = proof(seedConfirmedBlock(h.rpc, amount, NOW));
    h.state.down = true;
    await h.paint(headers);
    h.state.down = false;
    expect((await h.paint(headers)).status).toBe(201);
  });

  it("paint once for 7 days, also when nano402 did not see the failure", async () => {
    for (const recorded of [true, false]) {
      const h = createApp();
      if (!recorded) {
        vi.spyOn(h.ledger, "markRedemptionFailed").mockRejectedValue(new Error("stopped"));
        vi.spyOn(console, "error").mockImplementation(() => {});
      }
      const { amount, proof } = await h.challenge();
      const headers = proof(seedConfirmedBlock(h.rpc, amount, NOW));
      h.state.down = true;
      await h.paint(headers);
      h.state.down = false;
      h.state.now = NOW + 7 * 86_400 - 1;
      expect((await h.paint(headers)).status).toBe(201);
      expect((await h.paint(headers, 2)).status).toBe(409);
      expect(await h.pixel(2)).toBe(0);
    }
  });

  it("do not paint again weeks after a paint whose reply was lost", async () => {
    vi.useFakeTimers({ now: NOW * 1000, toFake: ["Date"] });
    const h = createApp();
    const at = (seconds: number) => {
      h.state.now = NOW + seconds;
      vi.setSystemTime(h.state.now * 1000);
    };
    const { amount, proof } = await h.challenge();
    const headers = proof(seedConfirmedBlock(h.rpc, amount, NOW));
    h.state.loseReplies = true;
    expect((await h.paint(headers)).status).toBe(503);
    // nano402 allows 5 more tries, each up to 7 days after the last. All fail but the final one.
    h.state.loseReplies = false;
    h.state.down = true;
    for (let i = 1; i <= 4; i++) {
      at(i * 7 * 86_400 - 60);
      expect((await h.paint(headers, 2)).status).toBe(503);
    }
    h.state.down = false;
    at(35 * 86_400 - 120);
    await h.ledger.credit("session-1", START.toString());
    const token = await signSessionToken("session-1", SECRET, { ttlSeconds: 1000, nowSeconds: h.state.now });
    // Any paint makes the canvas delete old operations.
    expect((await h.paint({ Authorization: `Bearer ${token}` }, 3)).status).toBe(201);
    expect((await h.paint(headers, 2)).status).toBe(409);
    expect(await h.pixel(2)).toBe(0);
  });

  it("do not paint with someone else's top-up and a guessable amount from the first release", async () => {
    const h = createApp();
    const { token, proof } = await h.challenge();
    // The first release added 1 to 99 times 10^24 raw to the price.
    const amount = (PRICE + 42n * 10n ** 24n).toString();
    const oldToken = await toFirstReleaseToken(token, { a: amount });
    const hash = seedConfirmedBlock(h.rpc, amount, NOW);
    await h.ledger.creditFromBlock({ hash, sessionId: "someone-else", amountRaw: amount });
    const res = await h.paint(proof(hash, { token: oldToken, amount }));
    expect(res.status).toBe(409);
    expect(await h.pixel(1)).toBe(0);
  });

  it("do not paint more pixels than were paid for", async () => {
    const h = createApp();
    const { amount, proof } = await h.challenge();
    const headers = proof(seedConfirmedBlock(h.rpc, amount, NOW));
    h.state.down = true;
    await h.paint(headers);
    h.state.down = false;
    const pixels = [1, 2, 3].map((x) => ({ x, y: 1, c: 20 }));
    expect((await h.paintBody({ pixels }, headers)).status).not.toBe(201);
    for (const { x } of pixels) expect(await h.pixel(x)).toBe(0);
    expect((await h.paint(headers)).status).toBe(201);
  });

  it("do not turn a paid pixel into session credit", async () => {
    const h = createApp();
    const { amount, proof } = await h.challenge();
    const hash = seedConfirmedBlock(h.rpc, amount, NOW);
    h.state.down = true;
    await h.paint(proof(hash));
    const credited = await h.ledger.creditFromBlock({ hash, sessionId: "session-1", amountRaw: amount });
    expect(credited).toMatchObject({ credited: false, code: "BLOCK_REPLAY" });
  });
});

describe("configuration", () => {
  it("keeps open invoices valid under another host name, but not for another site", async () => {
    const h = createApp({ fetchImpl: (async () => Response.json({ blocks: {}, history: [] })) as typeof fetch });
    const { amount, proof, token } = await h.challenge();
    const headers = { "Content-Type": "application/json", ...proof(seedConfirmedBlock(h.rpc, amount, NOW)) };
    const init = { method: "POST", headers, body: JSON.stringify({ x: 1, y: 1, c: 20 }) };
    const url = "https://place.example";
    const other = { ...h.env, NANO402_AUDIENCE: "other-place" };
    const check = async (env: typeof h.env) =>
      (await h.app.request(`${url}/api/check-payment`, { headers: { "X-Nano402-Challenge": token } }, env)).status;
    expect((await h.app.request(`${url}/api/pixels`, init, other)).status).toBe(402);
    expect(await check(other)).toBe(401);
    expect(await check(h.env)).toBe(200);
    expect((await h.app.request(`${url}/api/pixels`, init, h.env)).status).toBe(201);
  });

  it("refuses example secrets on every route that trusts them", async () => {
    for (const secret of ["replace-with-32-byte-random-hex", "change-me", "k3J9x-short"]) {
      const h = createApp({ secret });
      expect((await h.paint()).status).toBe(500);
      for (const path of ["/api/check-payment", "/api/sessions/topup", "/api/sessions/balance"]) {
        expect((await h.app.request(path, {}, h.env)).status).toBe(500);
      }
      expect((await h.app.request("/api/canvas", {}, h.env)).status).toBe(200);
    }
  });
});

describe("session renewal", () => {
  it("renews a recently expired token of the same session, but not a revoked one", async () => {
    const h = await sessionApp();
    const { renewSession } = await import("../src/web/session-renewal");
    const serverFetch = ((path: string, init: RequestInit) => h.app.request(path, init, h.env)) as typeof fetch;
    const token = h.auth.Authorization.slice("Bearer ".length);
    h.state.now = NOW + 2000;
    const renewed = await renewSession(token, serverFetch);
    expect(renewed).toMatchObject({ status: "renewed", balanceRaw: START.toString() });
    if (renewed.status !== "renewed") return;
    expect((await h.paint({ Authorization: `Bearer ${renewed.token}` })).status).toBe(201);
    expect(await h.balance()).toBe(START - PRICE);

    await h.ledger.revokeSession("session-1");
    expect((await renewSession(renewed.token, serverFetch)).status).toBe("rejected");
  });
});

describe("ledger data written by the first release", () => {
  /** The Durable Object storage calls the ledger uses, on a Map. */
  function createLedger(data: Map<string, unknown>): LedgerClient {
    const storage = {
      get: async (key: string) => structuredClone(data.get(key)),
      put: async (key: string, value: unknown) => void data.set(key, structuredClone(value)),
      delete: async (keys: string | string[]) => [keys].flat().forEach((k) => data.delete(k)),
      list: async ({ prefix }: { prefix: string }) =>
        new Map([...data].filter(([k]) => k.startsWith(prefix))),
      getAlarm: async () => null,
      setAlarm: async () => {},
      transaction: async <T>(fn: (txn: unknown) => Promise<T>) => fn(storage),
    };
    const ledger = new Nano402Ledger({ storage } as unknown as DurableObjectState);
    const stub = { fetch: (input: string, init?: RequestInit) => ledger.fetch(new Request(input, init)) };
    return createDurableObjectLedgerClient({
      idFromName: () => "global",
      get: () => stub,
    } as unknown as DurableObjectNamespace);
  }

  it("keeps balances and used payments, and never treats old payments as failed", async () => {
    const [flag, record] = ["A".repeat(64), "B".repeat(64)];
    const ledger = createLedger(
      new Map<string, unknown>([
        ["bal:old-session", "500"],
        [`block:${flag}`, true],
        [
          `block:${record}`,
          { hash: record, redeemedAt: NOW, expiresAt: NOW + 3600, challengeId: "c", resource: "POST /api/pixels", amountRaw: "5" },
        ],
      ])
    );
    expect((await ledger.balance("old-session")).balanceRaw).toBe("500");
    expect(await ledger.debit("old-session", "100")).toMatchObject({ ok: true, balanceRaw: "400" });
    expect(await ledger.isSessionRevoked!("old-session")).toBe(false);
    for (const hash of [flag, record]) {
      expect(await ledger.isBlockClaimed(hash)).toBe(true);
      const ref = { hash, challengeId: "c" };
      expect((await ledger.resumeRedemption!({ ...ref, resource: "POST /api/pixels" })).resumed).toBe(false);
      expect((await ledger.findTopup!(ref)).found).toBe(false);
    }
  });

  const invoices = async () => {
    const h = createApp();
    const res = await h.app.request("/api/sessions/topup/intent", { method: "POST" }, h.env);
    const intent = (await res.json()) as { intentToken: string; amountRaw: string };
    const paidTopup = seedConfirmedBlock(h.rpc, intent.amountRaw, NOW);
    const topup = async (intentToken: string) =>
      (await h.app.request(
        "/api/sessions/topup",
        { method: "POST", body: JSON.stringify({ hash: paidTopup, intentToken }) },
        h.env
      )).status;
    const pixel = await h.challenge();
    const paidPixel = seedConfirmedBlock(h.rpc, pixel.amount, NOW);
    return { h, intent, topup, pixel, paidPixel };
  };

  it("accepts invoices of the first release only until they expire, when it forgot what it used", async () => {
    const { h, intent, topup, pixel, paidPixel } = await invoices();
    const headers = pixel.proof(paidPixel, { token: await toFirstReleaseToken(pixel.token) });
    const oldIntent = await toFirstReleaseToken(intent.intentToken);
    h.state.now = NOW + 300;
    expect(await topup(oldIntent)).toBe(402);
    h.state.now = NOW + 120;
    expect((await h.paint(headers)).status).toBe(402);
    h.state.now = NOW + 119;
    expect((await h.paint(headers)).status).toBe(201);
    expect(await topup(oldIntent)).toBe(200);
  });

  it("accepts new invoices for an hour after they expire", async () => {
    const { h, intent, topup, pixel, paidPixel } = await invoices();
    h.state.now = NOW + 300 + 3600;
    expect(await topup(intent.intentToken)).toBe(402);
    h.state.now = NOW + 120 + 3600;
    expect((await h.paint(pixel.proof(paidPixel))).status).toBe(402);
    h.state.now--;
    expect((await h.paint(pixel.proof(paidPixel))).status).toBe(201);
    expect(await topup(intent.intentToken)).toBe(200);
  });
});
