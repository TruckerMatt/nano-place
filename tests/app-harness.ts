import { CanvasDO } from "../src/canvas-do";
import { createNanoPlaceApp, type Bindings } from "../src/index";
import { InMemoryLedgerClient } from "../src/nano402/ledger-do";
import { MockNanoRpcClient } from "../src/nano402/rpc";
import { decodePaymentRequired, encodeBase64Json } from "../src/nano402/x402";
import { MERCHANT } from "./helpers";

export const SECRET = "test-session-secret-0123456789abcdef";
export const NOW = 1_750_000_000;

/** Turns a challenge or top-up intent into one as the first release signed it. */
export async function toFirstReleaseToken(token: string, changes: { a?: string } = {}): Promise<string> {
  const toUrl = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const { v: _v, aud: _aud, ...old } = JSON.parse(atob(token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/")));
  const payload = toUrl(JSON.stringify({ ...old, ...changes }));
  const encoder = new TextEncoder();
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const derived = await crypto.subtle.digest("SHA-256", encoder.encode(`nano402:challenge:v1:${SECRET}`));
  const key = await crypto.subtle.importKey("raw", derived, algorithm, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
  return `${payload}.${toUrl(String.fromCharCode(...signature))}`;
}

/** Just enough of the canvas's SQL to run the real CanvasDO. */
export function createCanvas(sockets: unknown[] = []) {
  const ops = new Map<string, number>();
  const chunks = new Map<number, Uint8Array>();
  const queries: string[] = [];
  let total: number | undefined;
  const run = (query: string, args: unknown[]): Record<string, unknown>[] => {
    const q = query.trim().replace(/\s+/g, " ");
    queries.push(q);
    if (q.startsWith("SELECT op_key")) return ops.has(String(args[0])) ? [{ op_key: args[0] }] : [];
    if (q.startsWith("INSERT OR REPLACE INTO paint_ops")) ops.set(String(args[0]), Number(args[1]));
    if (q === "DELETE FROM paint_ops WHERE created_at < ?") {
      for (const [k, at] of ops) if (at < Number(args[0])) ops.delete(k);
    }
    if (q.startsWith("INSERT OR REPLACE INTO chunks")) chunks.set(Number(args[0]), args[1] as Uint8Array);
    if (q.startsWith("SELECT chunk_id")) return [...chunks].map(([chunk_id, data]) => ({ chunk_id, data }));
    if (q.startsWith("INSERT OR REPLACE INTO stats")) total = Number(args[0]);
    if (q.startsWith("SELECT val")) return total === undefined ? [] : [{ val: total }];
    return [];
  };
  const accepted: Array<{ ws: unknown; tags?: string[] }> = [];
  const ctx = {
    storage: {
      sql: {
        exec: (q: string, ...args: unknown[]) => {
          const rows = run(q, args);
          return { toArray: () => rows };
        },
      },
      transactionSync: <T>(fn: () => T) => fn(),
    },
    acceptWebSocket: (ws: unknown, tags?: string[]) => {
      accepted.push({ ws, tags });
      sockets.push(ws);
    },
    getWebSockets: (tag?: string) =>
      tag === undefined ? sockets : accepted.filter((a) => a.tags?.includes(tag)).map((a) => a.ws),
  };
  const canvas = new CanvasDO(ctx as unknown as DurableObjectState, {});
  return { canvas, ops, queries, accepted };
}

export function createApp(options: { fetchImpl?: typeof fetch; secret?: string | null } = {}) {
  const real = createCanvas();
  const rpc = new MockNanoRpcClient();
  const ledger = new InMemoryLedgerClient();
  const state = { down: false, loseReplies: false, breakReplies: false, now: NOW, snapshotBytes: 0, failCancels: 0 };
  const app = createNanoPlaceApp({
    rpcClient: rpc,
    ledger,
    nowSeconds: () => state.now,
    fetchImpl: options.fetchImpl,
  });
  const canvasFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (state.failCancels > 0 && String(input).includes("/cancel")) {
      state.failCancels--;
      throw new Error("canvas down");
    }
    if (state.down) throw new Error("canvas down");
    const req = new Request(input as string, init);
    const res = await real.canvas.fetch(req);
    if (state.loseReplies && new URL(req.url).pathname === "/paint") throw new Error("reply lost");
    if (state.breakReplies && new URL(req.url).pathname === "/paint") return new Response("{", res);
    if (new URL(req.url).pathname === "/snapshot") {
      const bytes = await res.arrayBuffer();
      state.snapshotBytes += bytes.byteLength;
      return new Response(res.status === 304 ? null : bytes, res);
    }
    return res;
  };
  /** Like a real stub, it keeps failing after its first error. */
  const makeStub = () => {
    let broken = false;
    return {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        if (broken) throw new Error("stub broken");
        try {
          return await canvasFetch(input, init);
        } catch (err) {
          broken = true;
          throw err;
        }
      },
    };
  };
  const env = {
    NANO_RPC_URL: "https://mock-rpc.local",
    NANO_NETWORK: "nano:mainnet",
    MERCHANT_NANO_ADDRESS: MERCHANT,
    NANO402_AUDIENCE: "nano-place",
    CANVAS_DO: { idFromName: () => "global", get: makeStub },
    SESSION_SECRET: options.secret === null ? undefined : options.secret ?? SECRET,
  } as unknown as Bindings;
  const paint = (headers: Record<string, string> = {}, x = 1) => paintBody({ x, y: 1, c: 20 }, headers);
  const paintBody = (body: unknown, headers: Record<string, string> = {}) =>
    app.request(
      "/api/pixels",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      },
      env
    );
  const challenge = async () => {
    const decoded = decodePaymentRequired((await paint()).headers.get("PAYMENT-REQUIRED")!);
    if (!decoded.ok) throw new Error("no challenge");
    const accepted = decoded.value.accepts[0];
    const token = accepted.extra?.challengeId as string;
    const proof = (hash: string, other: { token?: string; amount?: string } = {}) => ({
      "PAYMENT-SIGNATURE": encodeBase64Json({
        x402Version: 2,
        accepted: {
          ...accepted,
          amount: other.amount ?? accepted.amount,
          extra: { ...accepted.extra, challengeId: other.token ?? token },
        },
        payload: { hash, challengeId: other.token ?? token },
        resource: decoded.value.resource,
      }),
    });
    return { amount: accepted.amount, token, proof };
  };
  const pixel = async (x: number) =>
    ((await (await real.canvas.fetch(new Request(`https://canvas/pixel?x=${x}&y=1`))).json()) as {
      color: number;
    }).color;
  return { ...real, app, env, rpc, ledger, state, paint, paintBody, challenge, pixel };
}
