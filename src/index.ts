import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { renderSVG } from "uqr";
import { CanvasDO, getCanvasStub, readUtf8TextWithByteLimit } from "./canvas-do";
import {
  createDurableObjectLedgerClient,
  Nano402Ledger,
  type LedgerClient,
} from "./nano402/ledger-do";
import { verifyChallengeToken, type StatelessChallengePayload } from "./nano402/challenge";
import {
  createRpcClientFromEnv,
  nano402,
  resolveAudience,
  type Nano402PaymentContext,
} from "./nano402/middleware";
import type { NanoRpcClient } from "./nano402/rpc";
import { isPlaceholderSecret, PLACEHOLDER_SECRET_ERROR } from "./nano402/session";
import { createNano402SessionRoutes } from "./nano402/sessions-routes";
import {
  decodePaymentSignature,
  encodePaymentResponse,
  isValidBlockHash,
  isValidNanoAddress,
  normalizeNanoAddress,
  resolveCandidateBlockHash,
  verifyAndSettleNanoPayment,
  xnoToRaw,
  type NanoNetwork,
} from "./nano402/x402";
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  LATE_PROOF_SECONDS,
  MAX_BATCH_PIXELS,
  PIXEL_PRICE_XNO,
  RESUME_SECONDS,
  isValidPixelCoordParam,
  priceXnoForPixelCount,
  validatePixelBatch,
  type PixelInput,
} from "./palette";

export { CanvasDO, Nano402Ledger };

export type Bindings = {
  NANO_RPC_URL: string;
  /** Nodes that must agree on a payment. Defaults to 2 when NANO_RPC_URL lists several. */
  NANO_RPC_MIN_AGREEMENT?: string;
  NANO_RPC_MODE?: string;
  NANO_WS_URL?: string;
  NANO_NETWORK?: NanoNetwork;
  MERCHANT_NANO_ADDRESS: string;
  SESSION_SECRET?: string;
  CHALLENGE_SECRET?: string;
  /** Name of this site in payment challenges. Without it, the host name of each request. */
  NANO402_AUDIENCE?: string;
  NANO402_LEDGER: DurableObjectNamespace;
  CANVAS_DO: DurableObjectNamespace;
  ASSETS?: { fetch(request: Request): Promise<Response> };
};

type Variables = {
  nano402Payment?: Nano402PaymentContext;
  pixelBatch?: PixelInput[];
  /** Set when an earlier payment is used again because its pixels were never painted. */
  resumedPayment?: boolean;
};

export interface NanoPlaceAppOverrides {
  rpcClient?: NanoRpcClient;
  ledger?: LedgerClient;
  canvasStub?: Pick<DurableObjectStub, "fetch">;
  fetchImpl?: typeof fetch;
  nowSeconds?: () => number;
}

const NANO_URI_RE =
  /^nano:((?:nano|xrb)_[13][13-9a-km-uw-z]{59})(?:\?amount=(\d+))?$/;

const RETRIABLE_CHECK_RPC_ERROR_RE =
  /rate.?limit|too many|disabled|not allowed|not supported|unavailable|timeout|timed out|overloaded|connection error|fetcherror/i;

const MIN_TOPUP_XNO = "0.0005";
const MAX_PIXEL_BODY_BYTES = 16_384;
/** Amounts are unique, so more than one candidate block is already unusual. */
const MAX_BLOCK_INFO_LOOKUPS_PER_CHECK = 3;
/** Carries the challenge or top-up intent token to /api/check-payment, out of URLs and logs. */
const CHALLENGE_HEADER = "X-Nano402-Challenge";
const PIXELS_RESOURCE = "POST /api/pixels";
const TOPUP_RESOURCE = "POST session:topup";
const CHECK_GRACE_SECONDS = 300;
const INVOICE_SECONDS = 120;
const TOPUP_INTENT_SECONDS = 300;
/** The first release's amounts were multiples of this, with only 99 different values each. */
const GUESSABLE_AMOUNT_UNIT = 10n ** 24n;
const SESSION_TTL_SECONDS = 30 * 86_400;
const CHECK_CACHE_TTL_MS = 2_500;
const ALREADY_PAINTED = {
  error: "This payment has already been used to paint",
  code: "BLOCK_REPLAY",
};

interface PaintResult {
  placed: PixelInput[];
  totalPlaced: number;
  online: number;
  deduplicated?: boolean;
}

async function postNanoRpc(
  fetchFn: typeof fetch,
  rpcUrl: string,
  body: Record<string, unknown>,
  timeoutMs = 3500
): Promise<Record<string, unknown> | null> {
  const urls = rpcUrl
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const action = body.action;
  for (let i = 0; i < urls.length; i++) {
    const targetUrl = urls[i];
    const hasFallback = i < urls.length - 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) continue;
      const data: unknown = await res.json();
      if (!data || typeof data !== "object" || Array.isArray(data)) continue;
      const record = data as Record<string, unknown>;
      if (hasFallback && typeof record.error === "string") {
        if (
          action === "receivable" ||
          action === "account_history" ||
          RETRIABLE_CHECK_RPC_ERROR_RE.test(record.error) ||
          (action === "block_info" && /block not found/i.test(record.error))
        ) {
          continue;
        }
      }
      return record;
    } catch {
      continue;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

export function createNanoPlaceApp(overrides: NanoPlaceAppOverrides = {}) {
  const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  const fetchFn: typeof fetch =
    overrides.fetchImpl ?? ((input, init) => fetch(input, init));

  const getCanvas = (env: Bindings): Pick<DurableObjectStub, "fetch"> | null => {
    if (overrides.canvasStub) return overrides.canvasStub;
    if (env.CANVAS_DO) return getCanvasStub(env.CANVAS_DO, "global");
    return null;
  };

  const getLedger = (env: Bindings): LedgerClient | null => {
    if (overrides.ledger) return overrides.ledger;
    if (env.NANO402_LEDGER) {
      return createDurableObjectLedgerClient(env.NANO402_LEDGER, "global");
    }
    return null;
  };

  const getRpc = (env: Bindings): NanoRpcClient | null => {
    if (overrides.rpcClient) return overrides.rpcClient;
    return createRpcClientFromEnv(env);
  };

  const getNowSeconds = (): number =>
    overrides.nowSeconds ? overrides.nowSeconds() : Math.floor(Date.now() / 1000);

  /** Returns the claims of a token that this server signed for one of `resources`. */
  async function readChallenge(
    env: Bindings,
    requestUrl: string,
    token: string,
    resources: string[],
    graceSeconds: number
  ): Promise<StatelessChallengePayload | null> {
    for (const secret of [env.CHALLENGE_SECRET, env.SESSION_SECRET]) {
      if (!secret) continue;
      for (const resource of resources) {
        const result = await verifyChallengeToken(token, secret, {
          resource,
          payTo: env.MERCHANT_NANO_ADDRESS,
          network: env.NANO_NETWORK ?? "nano:mainnet",
          nowSeconds: getNowSeconds(),
          graceSeconds,
          audience: resolveAudience(undefined, env, requestUrl),
        });
        if (result.valid) return result.payload;
      }
    }
    return null;
  }

  // The last snapshot this isolate saw. The Durable Object confirms on each request that it is
  // still current, so visitors never get an old canvas but the 1 MB copy is rarely repeated.
  let snapshot: { etag: string; bytes: ArrayBuffer } | null = null;

  const corsMiddleware = cors({
    origin: "*",
    exposeHeaders: [
      "PAYMENT-REQUIRED",
      "PAYMENT-RESPONSE",
      "X-Nano402-Balance-Raw",
      "Retry-After",
    ],
    allowHeaders: ["Content-Type", "Authorization", "PAYMENT-SIGNATURE", CHALLENGE_HEADER],
  });

  // Skip CORS only on /api/ws so Hono never reconstructs a 101 Response (which breaks workerd).
  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/ws") {
      return next();
    }
    return corsMiddleware(c, async () => {
      await next();
      if (!c.res.headers.has("X-Content-Type-Options")) {
        c.header("X-Content-Type-Options", "nosniff");
      }
    });
  });

  // Anyone could sign challenges and sessions with an example or short secret.
  const refuseExampleSecrets: MiddlewareHandler<{ Bindings: Bindings }> = async (c, next) => {
    for (const secret of [c.env.SESSION_SECRET, c.env.CHALLENGE_SECRET]) {
      if (isPlaceholderSecret(secret)) {
        return c.json({ error: PLACEHOLDER_SECRET_ERROR }, 500);
      }
    }
    return next();
  };
  app.use("/api/pixels", refuseExampleSecrets);
  app.use("/api/check-payment", refuseExampleSecrets);
  app.use("/api/sessions/*", refuseExampleSecrets);

  const rpcPollCache = new Map<
    string,
    { expiresAt: number; data: Record<string, unknown> | null }
  >();

  async function cachedPostNanoRpc(
    rpcUrl: string,
    cacheKey: string,
    body: Record<string, unknown>
  ): Promise<Record<string, unknown> | null> {
    const now = Date.now();
    const hit = rpcPollCache.get(cacheKey);
    if (hit && hit.expiresAt > now) {
      return hit.data;
    }
    const data = await postNanoRpc(fetchFn, rpcUrl, body);
    if (data !== null) {
      rpcPollCache.set(cacheKey, { expiresAt: now + CHECK_CACHE_TTL_MS, data });
      if (rpcPollCache.size > 64) {
        for (const [k, v] of rpcPollCache) {
          if (v.expiresAt <= now) rpcPollCache.delete(k);
        }
      }
    }
    return data;
  }

  app.get("/health", (c) => {
    c.header("X-Content-Type-Options", "nosniff");
    return c.json({
      ok: true,
      service: "nano-place",
      network: c.env.NANO_NETWORK ?? "nano:mainnet",
      width: CANVAS_WIDTH,
      height: CANVAS_HEIGHT,
      pricePerPixelXno: PIXEL_PRICE_XNO,
      maxBatchPixels: MAX_BATCH_PIXELS,
    });
  });

  app.get("/api/canvas", async (c) => {
    const stub = getCanvas(c.env);
    if (!stub) {
      return c.json({ error: "Server misconfigured: missing CANVAS_DO binding" }, 500);
    }
    const known = snapshot;
    const res = await stub.fetch(
      "https://canvas/snapshot",
      known ? { headers: { "If-None-Match": known.etag } } : undefined
    );
    let bytes: ArrayBuffer;
    let etag: string | null;
    if (known && res.status === 304) {
      ({ bytes, etag } = known);
    } else if (res.ok) {
      bytes = await res.arrayBuffer();
      etag = res.headers.get("ETag");
      if (etag) snapshot = { etag, bytes };
    } else {
      return c.json({ error: "Failed to load canvas snapshot" }, 502);
    }
    const headers: Record<string, string> = {
      // Browsers keep a copy but ask every time whether it is still current.
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      ...(etag ? { ETag: etag } : {}),
    };
    if (etag && c.req.header("If-None-Match") === etag) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(bytes, {
      status: 200,
      headers: { ...headers, "Content-Type": "application/octet-stream" },
    });
  });

  app.get("/api/stats", async (c) => {
    const stub = getCanvas(c.env);
    if (!stub) {
      return c.json({ error: "Server misconfigured: missing CANVAS_DO binding" }, 500);
    }
    const res = await stub.fetch("https://canvas/stats");
    if (!res.ok) {
      return c.json({ error: "Failed to load canvas stats" }, 502);
    }
    const stats = (await res.json()) as {
      width: number;
      height: number;
      totalPlaced: number;
      online: number;
    };
    const merchant = isValidNanoAddress(c.env.MERCHANT_NANO_ADDRESS)
      ? normalizeNanoAddress(c.env.MERCHANT_NANO_ADDRESS)
      : "";
    return c.json({
      ...stats,
      pricePerPixelXno: PIXEL_PRICE_XNO,
      maxBatchPixels: MAX_BATCH_PIXELS,
      minTopupXno: MIN_TOPUP_XNO,
      network: c.env.NANO_NETWORK ?? "nano:mainnet",
      merchantAddress: merchant,
      wsUrl: c.env.NANO_WS_URL ?? null,
    });
  });

  app.get("/api/pixel", async (c) => {
    const x = isValidPixelCoordParam(c.req.query("x"));
    const y = isValidPixelCoordParam(c.req.query("y"));
    if (x === null || y === null) {
      return c.json(
        { error: `Invalid x or y coordinate (expected integers 0..${CANVAS_WIDTH - 1})` },
        400
      );
    }
    const stub = getCanvas(c.env);
    if (!stub) {
      return c.json({ error: "Server misconfigured: missing CANVAS_DO binding" }, 500);
    }
    const res = await stub.fetch(`https://canvas/pixel?x=${x}&y=${y}`);
    if (!res.ok) {
      return c.json({ error: "Failed to load pixel metadata" }, 502);
    }
    const data = await res.json();
    return c.json(data);
  });

  app.get("/api/ws", async (c) => {
    const upgrade = c.req.header("Upgrade") ?? "";
    if (upgrade.toLowerCase() !== "websocket") {
      c.header("X-Content-Type-Options", "nosniff");
      return c.json({ error: "Expected WebSocket upgrade" }, 426);
    }
    const origin = c.req.header("Origin");
    const reqUrl = new URL(c.req.url);
    {
      // Browsers always send Origin here, so a request without it is not our page.
      let allowed = false;
      try {
        const originUrl = new URL(origin ?? "");
        const isLocalReq =
          reqUrl.hostname === "localhost" || reqUrl.hostname === "127.0.0.1";
        const isLocalOrigin =
          originUrl.hostname === "localhost" ||
          originUrl.hostname === "127.0.0.1";
        allowed =
          originUrl.origin === reqUrl.origin || (isLocalReq && isLocalOrigin);
      } catch {
        allowed = false;
      }
      if (!allowed) {
        c.header("X-Content-Type-Options", "nosniff");
        return c.json({ error: "Forbidden origin" }, 403);
      }
    }
    const stub = getCanvas(c.env);
    if (!stub) {
      c.header("X-Content-Type-Options", "nosniff");
      return c.json({ error: "Server misconfigured: missing CANVAS_DO binding" }, 500);
    }
    const wsUrl = new URL(c.req.url);
    wsUrl.pathname = "/ws";
    const forwarded = new Request(wsUrl.toString(), c.req.raw);
    return stub.fetch(forwarded);
  });

  app.get("/api/qr", (c) => {
    const uri = c.req.query("uri") ?? "";
    const match = NANO_URI_RE.exec(uri);
    if (!match || uri.length > 256) {
      return c.json(
        { error: "Invalid uri parameter (expected nano:<address>[?amount=<raw>])" },
        400
      );
    }

    const address = match[1];
    if (!isValidNanoAddress(address)) {
      return c.json({ error: "Invalid Nano address checksum" }, 400);
    }

    const merchant = c.env.MERCHANT_NANO_ADDRESS;
    if (!isValidNanoAddress(merchant)) {
      return c.json(
        { error: "Server misconfigured: invalid MERCHANT_NANO_ADDRESS" },
        500
      );
    }
    if (normalizeNanoAddress(address) !== normalizeNanoAddress(merchant)) {
      return c.json(
        { error: "QR endpoint only renders URIs for this merchant address" },
        400
      );
    }

    const svg = renderSVG(uri, {
      ecc: "M",
      border: 2,
      pixelSize: 6,
      whiteColor: "#ffffff",
      blackColor: "#0a0e14",
    });

    return new Response(svg, {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "public, max-age=300",
      },
    });
  });

  app.get("/api/check-payment", async (c) => {
    c.header("Cache-Control", "no-store");
    const merchantRaw = c.env.MERCHANT_NANO_ADDRESS;
    if (!isValidNanoAddress(merchantRaw)) {
      return c.json(
        { error: "Server misconfigured: invalid MERCHANT_NANO_ADDRESS" },
        500
      );
    }
    const ledger = getLedger(c.env);
    if (!c.env.NANO_RPC_URL || !ledger) {
      return c.json(
        { error: "Server misconfigured: missing RPC or ledger binding" },
        500
      );
    }

    // Only the holder of the signed challenge may learn which block paid it. The amount and the
    // start time come from the challenge, so nobody can look for other people's payments.
    const token = c.req.header(CHALLENGE_HEADER)?.trim();
    const challenge = token
      ? await readChallenge(
          c.env,
          c.req.url,
          token,
          [PIXELS_RESOURCE, TOPUP_RESOURCE],
          CHECK_GRACE_SECONDS
        )
      : null;
    if (!challenge?.ex) {
      return c.json(
        {
          error: `A valid payment challenge is required in the ${CHALLENGE_HEADER} header`,
          code: "CHALLENGE_REQUIRED",
        },
        401
      );
    }
    const amount = challenge.a;
    const since = challenge.iat;

    const merchant = normalizeNanoAddress(merchantRaw);
    let blockInfoLookups = 0;

    const recData = await cachedPostNanoRpc(
      c.env.NANO_RPC_URL,
      `receivable:${merchant}`,
      {
        action: "receivable",
        account: merchant,
        count: 200,
        source: "true",
        only_confirmed: "true",
      }
    );
    const recBlocks = recData?.blocks;
    if (recBlocks && typeof recBlocks === "object" && !Array.isArray(recBlocks)) {
      for (const [hash, info] of Object.entries(recBlocks as Record<string, unknown>)) {
        if (!isValidBlockHash(hash) || !info || typeof info !== "object") continue;
        const entryAmount = (info as { amount?: unknown }).amount;
        if (typeof entryAmount === "string" && entryAmount === amount) {
          const normalizedHash = hash.toUpperCase();
          if (await ledger.isBlockClaimed(normalizedHash)) continue;
          if (blockInfoLookups >= MAX_BLOCK_INFO_LOOKUPS_PER_CHECK) break;
          blockInfoLookups++;
          const blockInfo = await cachedPostNanoRpc(c.env.NANO_RPC_URL, `block:${normalizedHash}`, {
            action: "block_info",
            json_block: "true",
            hash: normalizedHash,
          });
          if (!blockInfo) continue;
          if (blockInfo.confirmed !== undefined && blockInfo.confirmed !== true && blockInfo.confirmed !== "true") {
            continue;
          }
          const rawTs = blockInfo.local_timestamp;
          const ts =
            typeof rawTs === "string" && /^\d+$/.test(rawTs) ? Number(rawTs) : 0;
          // Fail closed when local_timestamp is missing or stale.
          if (ts <= 0 || ts < since - 60) continue;
          return c.json({ found: true, hash: normalizedHash });
        }
      }
    }

    const histData = await cachedPostNanoRpc(
      c.env.NANO_RPC_URL,
      `history:${merchant}`,
      {
        action: "account_history",
        account: merchant,
        count: 50,
      }
    );
    const history = histData?.history;
    if (Array.isArray(history)) {
      for (const item of history) {
        if (!item || typeof item !== "object") continue;
        const entry = item as {
          type?: unknown;
          account?: unknown;
          amount?: unknown;
          local_timestamp?: unknown;
          hash?: unknown;
        };
        if (typeof entry.amount !== "string" || entry.amount !== amount) continue;
        const ts =
          typeof entry.local_timestamp === "string" && /^\d+$/.test(entry.local_timestamp)
            ? Number(entry.local_timestamp)
            : 0;
        if (ts <= 0 || ts < since - 60) continue;

        let candidateHash: string | null = null;
        if (
          entry.type === "send" &&
          typeof entry.account === "string" &&
          isValidNanoAddress(entry.account) &&
          normalizeNanoAddress(entry.account) === merchant &&
          typeof entry.hash === "string" &&
          isValidBlockHash(entry.hash)
        ) {
          candidateHash = entry.hash.toUpperCase();
        } else if (
          entry.type === "receive" &&
          typeof entry.hash === "string" &&
          isValidBlockHash(entry.hash)
        ) {
          if (blockInfoLookups >= MAX_BLOCK_INFO_LOOKUPS_PER_CHECK) break;
          blockInfoLookups++;
          const info = await cachedPostNanoRpc(c.env.NANO_RPC_URL, `block:${entry.hash.toUpperCase()}`, {
            action: "block_info",
            json_block: "true",
            hash: entry.hash.toUpperCase(),
          });
          if (
            info &&
            (info.confirmed === undefined ||
              info.confirmed === true ||
              info.confirmed === "true")
          ) {
            const contents = info.contents as { link?: unknown } | undefined;
            if (contents && typeof contents.link === "string" && isValidBlockHash(contents.link)) {
              candidateHash = contents.link.toUpperCase();
            }
          }
        }

        if (candidateHash && !(await ledger.isBlockClaimed(candidateHash))) {
          return c.json({ found: true, hash: candidateHash });
        }
      }
    }

    return c.json({ found: false });
  });

  app.route(
    "/api/sessions",
    createNano402SessionRoutes({
      minTopupXno: MIN_TOPUP_XNO,
      sessionTtlSeconds: SESSION_TTL_SECONDS,
      intentTtlSeconds: TOPUP_INTENT_SECONDS,
      lateProofGraceSeconds: LATE_PROOF_SECONDS,
      rpcClient: overrides.rpcClient,
      ledger: overrides.ledger,
      nowSeconds: overrides.nowSeconds,
    })
  );

  // Memoize one nano402 middleware per batch size (1..25) so pricing is exact and cheap.
  const batchPaywalls = new Map<number, MiddlewareHandler>();
  const getBatchPaywall = (count: number): MiddlewareHandler => {
    const existing = batchPaywalls.get(count);
    if (existing) return existing;
    const mw = nano402({
      priceXno: priceXnoForPixelCount(count),
      maxTimeoutSeconds: INVOICE_SECONDS,
      lateProofGraceSeconds: LATE_PROOF_SECONDS,
      description:
        count === 1
          ? "Paint 1 pixel on NanoPlace"
          : `Paint ${count} pixels on NanoPlace`,
      rpcClient: overrides.rpcClient,
      ledger: overrides.ledger,
      nowSeconds: overrides.nowSeconds,
    });
    batchPaywalls.set(count, mw);
    return mw;
  };

  // Validate body size, pixel coordinates & batch size BEFORE charging XNO.
  const validateBatchMiddleware: MiddlewareHandler<{
    Bindings: Bindings;
    Variables: Variables;
  }> = async (c, next) => {
    const contentLen = Number(c.req.header("Content-Length") ?? "0");
    if (Number.isFinite(contentLen) && contentLen > MAX_PIXEL_BODY_BYTES) {
      return c.json({ error: "Payload too large" }, 413);
    }

    let rawBody: string;
    try {
      const readResult = await readUtf8TextWithByteLimit(
        c.req.raw.body,
        MAX_PIXEL_BODY_BYTES
      );
      if (readResult === null) {
        return c.json({ error: "Payload too large" }, 413);
      }
      rawBody = readResult;
    } catch {
      return c.json({ error: "Invalid request body" }, 400);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const result = validatePixelBatch(parsed);
    if (!result.ok) {
      return c.json({ error: result.error }, 400);
    }
    c.set("pixelBatch", result.pixels);
    return next();
  };

  /**
   * A payment is redeemed before its pixels are painted. If painting then failed, the same
   * proof may paint once more: the block is claimed, the canvas has no paint for it, and the
   * caller holds the signed challenge whose unique amount the block paid.
   *
   * nano402 resumes failed payments too, but only those it saw fail, not after a crash. When
   * both would act, the canvas decides: it paints only once for each block hash.
   */
  const resumePaidPaintMiddleware: MiddlewareHandler<{
    Bindings: Bindings;
    Variables: Variables;
  }> = async (c, next) => {
    const header = c.req.header("PAYMENT-SIGNATURE");
    const pixels = c.get("pixelBatch");
    const stub = getCanvas(c.env);
    const ledger = getLedger(c.env);
    const rpc = getRpc(c.env);
    if (!header || !pixels || !stub || !ledger || !rpc) return next();
    const decoded = decodePaymentSignature(header);
    if (!decoded.ok) return next();
    const { accepted, payload } = decoded.value;
    const hash = resolveCandidateBlockHash(payload)?.toUpperCase();
    const token = payload.challengeId ?? accepted.extra?.challengeId;
    if (!hash || typeof token !== "string") return next();
    if (!(await ledger.isBlockClaimed(hash))) return next();

    const challenge = await readChallenge(
      c.env,
      c.req.url,
      token.trim(),
      [PIXELS_RESOURCE],
      RESUME_SECONDS - INVOICE_SECONDS
    );
    if (!challenge?.ex) return next();
    // Someone else's payment, even a top-up, can have the same guessable amount.
    if (BigInt(challenge.a) % GUESSABLE_AMOUNT_UNIT === 0n) return next();
    if (BigInt(challenge.a) < xnoToRaw(priceXnoForPixelCount(pixels.length))) return next();

    const unavailable = () => {
      c.header("Retry-After", "5");
      return c.json(
        {
          error: "Your payment was received but not painted yet. Try again with the same payment.",
          transaction: hash,
        },
        503
      );
    };
    try {
      const res = await stub.fetch(`https://canvas/op?key=${hash}`);
      if (!res.ok) return unavailable();
      if (((await res.json()) as { painted?: unknown }).painted !== false) {
        return c.json(ALREADY_PAINTED, 409);
      }
    } catch {
      return unavailable();
    }

    // Look the block up only by hash: a signed block in the proof must never be sent again.
    const verified = await verifyAndSettleNanoPayment(
      rpc,
      { hash },
      {
        expectedPayTo: normalizeNanoAddress(c.env.MERCHANT_NANO_ADDRESS),
        expectedRawAmount: BigInt(challenge.a),
        exactAmount: true,
        minBlockTimestamp: challenge.iat,
        maxBlockAgeSeconds: RESUME_SECONDS + 120,
        strictTimestamp: true,
        nowSeconds: getNowSeconds,
      }
    );
    if (!verified.valid) {
      return verified.code === "RPC_ERROR" ? unavailable() : next();
    }
    const network = c.env.NANO_NETWORK ?? "nano:mainnet";
    c.set("nano402Payment", {
      method: "x402",
      transaction: hash,
      payer: verified.payer,
      amountRaw: challenge.a,
      network,
    });
    c.set("resumedPayment", true);
    c.header(
      "PAYMENT-RESPONSE",
      encodePaymentResponse({ success: true, transaction: hash, network, payer: verified.payer })
    );
    return next();
  };

  const dynamicPaywallMiddleware: MiddlewareHandler<{
    Bindings: Bindings;
    Variables: Variables;
  }> = async (c, next) => {
    const pixels = c.get("pixelBatch");
    if (!pixels || pixels.length < 1) {
      return c.json({ error: "Missing validated pixel batch" }, 400);
    }
    // Without a canvas nothing can be painted, so do not take a payment.
    if (!getCanvas(c.env)) {
      return c.json({ error: "Server misconfigured: missing CANVAS_DO binding" }, 500);
    }
    if (c.get("resumedPayment")) return next();
    const paywall = getBatchPaywall(pixels.length);
    return paywall(c, next);
  };

  app.post(
    "/api/pixels",
    validateBatchMiddleware,
    resumePaidPaintMiddleware,
    dynamicPaywallMiddleware,
    async (c) => {
      const pixels = c.get("pixelBatch")!;
      const payment = c.get("nano402Payment");
      const ledger = getLedger(c.env);
      if (!getCanvas(c.env)) {
        return c.json({ error: "Server misconfigured: missing CANVAS_DO binding" }, 500);
      }
      // A stub stays broken once its Durable Object was reset, so each attempt gets a new one.
      const askCanvas = (path: string, init: RequestInit) =>
        getCanvas(c.env)!.fetch(`https://canvas${path}`, init);

      const idempotencyKey =
        payment?.transaction ??
        (payment?.method === "session" ? `sess:${crypto.randomUUID()}` : undefined);
      const paintBody = JSON.stringify({
        pixels,
        payer: payment?.payer,
        tx: payment?.transaction,
        paidVia: payment?.method ?? "x402",
        idempotencyKey,
      });

      let painted: PaintResult | null = null;
      let rejected = false;
      let replyLost = false;
      const retryDelays = [0, 50, 150];
      for (const delay of retryDelays) {
        if (delay > 0) {
          await new Promise((r) => setTimeout(r, delay));
        }
        try {
          const res = await askCanvas("/paint", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: paintBody,
          });
          if (res.ok) {
            // Read it here: an error after a successful paint would make nano402 refund it.
            painted = (await res.json()) as PaintResult;
            break;
          }
          if (res.status >= 400 && res.status < 500) {
            rejected = true;
            break;
          }
        } catch {
          // Retry transient DO failure with same idempotencyKey
        }
        replyLost = true;
      }

      if (painted?.deduplicated && !replyLost) {
        // An earlier request with this payment painted other pixels, not these.
        c.res.headers.delete("PAYMENT-RESPONSE");
        return c.json(ALREADY_PAINTED, 409);
      }

      if (!painted && payment?.method === "session" && idempotencyKey) {
        // Unclear whether it was painted: let the canvas decide before giving money back.
        for (const delay of retryDelays) {
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
          try {
            const res = await askCanvas(
              `/cancel?key=${encodeURIComponent(idempotencyKey)}`,
              { method: "POST" }
            );
            if (!res.ok) continue;
            const outcome = (await res.json()) as {
              painted: boolean;
              totalPlaced: number;
              online: number;
            };
            if (outcome.painted) {
              painted = {
                placed: pixels,
                totalPlaced: outcome.totalPlaced,
                online: outcome.online,
              };
            }
            break;
          } catch {
            // Canvas unreachable: refund below if it stays so.
          }
        }
      }

      if (!painted) {
        // Never emit a PAYMENT-RESPONSE success header on a failed paint response.
        c.res.headers.delete("PAYMENT-RESPONSE");
        let refunded = false;
        if (payment?.method === "session" && payment.sessionId && payment.amountRaw && ledger) {
          for (const delay of retryDelays) {
            if (delay > 0) await new Promise((r) => setTimeout(r, delay));
            try {
              // The operation id makes the ledger apply this refund once, however often it is sent.
              const refund = await ledger.credit(
                payment.sessionId,
                payment.amountRaw,
                `refund:${idempotencyKey}`
              );
              c.header("X-Nano402-Balance-Raw", refund.balanceRaw);
              refunded = true;
              break;
            } catch {
              // Its outcome is unknown: send the same refund again.
            }
          }
        }
        if (payment?.method !== "session") c.header("Retry-After", "5");
        return c.json(
          {
            error: refunded
              ? "Canvas temporarily unavailable; prepaid session refunded"
              : payment?.method === "session"
                ? "Canvas temporarily unavailable, and the refund could not be confirmed. Check your balance."
                : "Your payment was received but not painted yet. Try again with the same payment within 7 days.",
            refunded,
            transaction: payment?.transaction ?? null,
          },
          // Never 5xx for sessions: nano402 would refund too, under another operation id.
          payment?.method === "session" ? 424 : rejected ? 400 : 503
        );
      }

      return c.json(
        {
          placed: painted.placed,
          totalPlaced: painted.totalPlaced,
          online: painted.online,
          payment: {
            method: payment?.method ?? "x402",
            transaction: payment?.transaction ?? null,
            payer: payment?.payer ?? null,
            balanceRaw: payment?.balanceRaw ?? null,
          },
        },
        201
      );
    }
  );

  app.all("*", async (c) => {
    if (
      (c.req.method === "GET" || c.req.method === "HEAD") &&
      !c.req.path.startsWith("/api/") &&
      c.env?.ASSETS
    ) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return c.json({ error: "Not found" }, 404);
  });

  return app;
}

const app = createNanoPlaceApp();
export default app;
