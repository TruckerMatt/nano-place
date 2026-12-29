# NanoPlace

A **1000 × 1000 (1,000,000-pixel)** feeless collaborative pixel canvas powered by **[Nano402](https://github.com/TruckerMatt/nano402)** (`x402` v2) micropayments and **[WebNano](https://github.com/TruckerMatt/webnano)**, running on Cloudflare Workers + SQLite Durable Objects with real-time Hibernatable WebSockets.

**Live App:** https://nano-place.betatestermatt.workers.dev

## Features

- **Massive 1,000,000-pixel canvas (`1000 × 1000`)** with crisp pixelated zoom (`0.5×`–`40×`), desktop wheel-zoom + drag-pan, mobile 1-finger pan + 2-finger pinch-zoom, clickable minimap, shareable coordinate URLs (`/?x=500&y=500&z=12`), and PNG snapshot export.
- **32-color `r/place` palette** (including Nano Blue `#209CE9`).
- **Low-stakes micropayments (`0.0001 XNO` per pixel)** using Nano402 (`x402` v2):
  - **Single Pixel** mode (pay-per-pixel or instant prepaid click).
  - **Multi-Pixel Stamp / Batch Draft** (up to **25 pixels in 1 transaction**, deduplicated by coordinate keeping the last color).
  - **Prepaid Paint Sessions** (`10 px · 0.001 XNO`, `50 px · 0.005 XNO`, `100 px · 0.01 XNO`, or custom) for **0ms-latency instant painting** with automatic refund if a canvas write ever fails.
- **All wallet options supported:**
  - `window.nano` 1-click browser extension ([WebNano](https://github.com/TruckerMatt/webnano))
  - [WebNano Web & Mobile PWA](https://webnano-wallet.betatestermatt.workers.dev) exact-raw popup
  - `nano:` deep link (**Open in Nano Wallet** — Natrium / Nautilus / Nault / WebNano Android APK)
  - QR code + live `wss://ws.nano.to` confirmation listener + mobile auto-detect on return + manual 64-char block hash fallback
- **Pixel Inspector:** Inspect any pixel's color, painter address, payment method (`x402 v2 Direct` or `Prepaid Session`), timestamp, and `blocklattice.io` transaction link.

## Architecture

- **Storage (`CanvasDO` SQLite Durable Object):**
  - Stores the `1000 × 1000` canvas as 100 chunks (`100 × 100` bytes each, `10,000`-byte BLOB per touched chunk) in SQLite, plus `pixel_meta`, `stats`, and idempotent `paint_ops` (indexed and pruned).
  - Cold starts load only touched chunks into a `Uint8Array(1_000_000)` buffer; writes commit atomically in `transactionSync(...)` with rollback cache invalidation.
- **Real-Time Sync:**
  - Cloudflare **Hibernatable WebSockets** at `/api/ws` broadcast `{ type: "pixels", pixels, totalPlaced, online }` on every placement with same-origin enforcement, 500-socket cap, and 5s per-socket ping throttling.
- **Payments (`Nano402Ledger` SQLite Durable Object):**
  - Vendored standalone `src/nano402/` core (Blake2b state-block hashing, stateless HMAC `x402` v2 challenges, multi-RPC failover, replay protection, and prepaid session metering).
  - `POST /api/pixels` validates request size (16 KB streaming UTF-8 cap), coordinates, palette bounds, and batch cap (`≤ 25`) **before** charging, and memoizes one `nano402` paywall per batch size so underpayment attacks (e.g., submitting a 1-pixel challenge for a 5-pixel batch) are rejected with `402`.
- **Edge Security:**
  - Strict Content-Security-Policy in `src/web/_headers`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, zero `innerHTML` with dynamic data, fail-closed `postMessage` origin & source checks.

## Local Development

```bash
npm install
npm run build
npm test
npm run typecheck
```

To run locally with Wrangler, copy `.dev.vars.example` to `.dev.vars`, set a random `SESSION_SECRET`, and run:

```bash
npm run dev
```

## Deploy to Cloudflare Workers

```bash
npm run build
npx wrangler deploy
npx wrangler secret put SESSION_SECRET
```

## Ecosystem Links

- **Nano402 (HTTP 402 / `x402` v2 middleware):** https://github.com/TruckerMatt/nano402
- **Nano402 Live Edge Demo:** https://nano402-edge.betatestermatt.workers.dev
- **WebNano (Extension, PWA & Android APK):** https://github.com/TruckerMatt/webnano
- **WebNano Web & Mobile Wallet:** https://webnano-wallet.betatestermatt.workers.dev
- **Latest WebNano Downloads (APK, Chrome, Firefox):** https://github.com/TruckerMatt/webnano/releases/tag/v0.1.1

## License

MIT © TruckerMatt
