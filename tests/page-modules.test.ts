import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openLiveSocket } from "../src/web/live-socket";
import { PaidProofs } from "../src/web/paid-proofs";
import { createApp, NOW } from "./app-harness";
import { seedConfirmedBlock } from "./helpers";

describe("paid proofs kept by the page", () => {
  const createStorage = () => {
    const data = new Map<string, string>();
    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
    };
  };
  const body = JSON.stringify({ pixels: [{ x: 1, y: 1, c: 20 }] });

  async function paidWhileDown() {
    const h = createApp();
    const storage = createStorage();
    const open = () => new PaidProofs(storage, () => h.state.now);
    const { amount, proof } = await h.challenge();
    const headers = proof(seedConfirmedBlock(h.rpc, amount, NOW));
    const server = (async (_url, init) =>
      h.app.request("/api/pixels", init as RequestInit, h.env)) as typeof fetch;
    const send = (proofs: PaidProofs, extra: Record<string, string>) =>
      proofs.track(server)("/api/pixels", {
        method: "POST",
        headers: new Headers({ "Content-Type": "application/json", ...extra }),
        body,
      });
    h.state.down = true;
    expect((await send(open(), headers)).status).toBe(503);
    return { h, open, send, headers, proof };
  }

  it("paints after the dialog closed and the page was reloaded", async () => {
    const { h, open, send } = await paidWhileDown();
    h.state.now = NOW + 600;
    h.state.down = false;
    const proofs = open();
    const kept = proofs.next()!;
    expect(kept.body).toBe(body);
    expect((await send(proofs, { "PAYMENT-SIGNATURE": kept.signature })).status).toBe(201);
    expect(await h.pixel(1)).toBe(20);
    expect(open().next()).toBeNull();
  });

  it("offers a payment exactly as long as the server accepts it", async () => {
    const { h, open } = await paidWhileDown();
    // The server redeemed it but could not paint.
    h.state.now = NOW + 7 * 86_400 - 1;
    expect(open().next()).not.toBeNull();
    h.state.now = NOW + 7 * 86_400;
    expect(open().next()).toBeNull();

    // Unknown whether it arrived at all.
    h.state.now = NOW;
    const { proof } = await h.challenge();
    const offline = open().track((async () => new Response("", { status: 502 })) as typeof fetch);
    await offline("/api/pixels", { method: "POST", headers: proof("D".repeat(64)), body });
    const unknown = open().next()!;
    expect(unknown.expiresAt).toBe(NOW + 120 + 3600);
  });

  it("keeps a payment after a network error and drops only the proof that is refused", async () => {
    const { h, open, send, proof, headers } = await paidWhileDown();
    const kept = open().next()!;
    const offline = open().track((async () => {
      throw new TypeError("offline");
    }) as typeof fetch);
    const init = { method: "POST", headers, body };
    await expect(offline("/api/pixels", init)).rejects.toThrow("offline");
    expect(open().next()).toEqual(kept);

    const refuse = open().track((async () => Response.json({}, { status: 402 })) as typeof fetch);
    await refuse("/api/pixels", { ...init, headers: proof("B".repeat(64)) });
    expect(open().next()).toEqual(kept);

    h.state.down = false;
    await send(open(), headers);
    expect(open().next()).toBeNull();
  });

  it("works without browser storage", async () => {
    const h = createApp();
    const { proof } = await h.challenge();
    const proofs = new PaidProofs(null, () => NOW);
    const down = proofs.track((async () => new Response("", { status: 503 })) as typeof fetch);
    await down("/api/pixels", { method: "POST", headers: proof("C".repeat(64)), body });
    expect(proofs.next()?.body).toBe(body);
  });
});

describe("live socket", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  class FakeWebSocket extends EventTarget {
    readyState = 1;
    send() {}
  }

  it("reports missed updates on the first open after a refused attempt", () => {
    const sockets: FakeWebSocket[] = [];
    const opens: boolean[] = [];
    openLiveSocket(
      "wss://nano-place.test/api/ws",
      { onOpen: (missed) => opens.push(missed), onClose() {}, onMessage() {} },
      () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws as unknown as WebSocket;
      }
    );
    // Never opened: the server refused it, for example because of a socket cap.
    sockets[0].dispatchEvent(new Event("close"));
    vi.advanceTimersByTime(1000);
    sockets[1].dispatchEvent(new Event("open"));
    expect(opens).toEqual([true]);
    sockets[1].dispatchEvent(new Event("close"));
    vi.advanceTimersByTime(1000);
    sockets[2].dispatchEvent(new Event("open"));
    expect(opens).toEqual([true, true]);
  });

  it("does not refresh when the first attempt opens", () => {
    const ws = new FakeWebSocket();
    const opens: boolean[] = [];
    openLiveSocket(
      "wss://nano-place.test/api/ws",
      { onOpen: (missed) => opens.push(missed), onClose() {}, onMessage() {} },
      () => ws as unknown as WebSocket
    );
    ws.dispatchEvent(new Event("open"));
    expect(opens).toEqual([false]);
  });
});
