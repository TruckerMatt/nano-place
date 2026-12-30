# NanoPlace

A **1000 × 1000 (1,000,000-pixel)** feeless collaborative pixel canvas powered by **[Nano402](https://github.com/TruckerMatt/nano402)** (`x402` v2) micropayments and **[WebNano](https://github.com/TruckerMatt/webnano)**, running on Cloudflare Workers + SQLite Durable Objects with real-time Hibernatable WebSockets.

**Live App:** https://nano-place.betatestermatt.workers.dev

## Features

- **Massive 1,000,000-pixel canvas (`1000 × 1000`)** with crisp pixelated zoom (`0.5×`–`40×`), desktop wheel-zoom + drag-pan, mobile 1-finger pan + 2-finger pinch-zoom, clickable minimap, shareable coordinate URLs (`/?x=500&y=500&z=12`), and PNG snapshot export.
- **32-color `r/place` palette** (including Nano Blue `#209CE9`).
- **Low-stakes micropayments (`0.0001 XNO` per pixel)** using Nano402 (`x402` v2):
  - **Single Pixel** mode (pay-per-pixel or instant prepaid click).
  - **Multi-Pixel Stamp / Batch Draft** (up to **25 pixels in 1 transaction**, deduplicated by coordinate keeping the last color).
  - **Prepaid Paint Sessions** (`10 px · 0.001 XNO`, `50 px · 0.005 XNO`, `100 px · 0.01 XNO`, or custom) for **0ms-latency instant painting** with automatic refund if a canvas write fails. A session token is valid for 30 days and lives only in the browser. The page shows the expiry date and renews the token halfway through; an expired token can still be renewed for 30 days. After that, or when the token is cleared, the balance is lost.
- **All wallet options supported:**
  - `window.nano` 1-click browser extension ([WebNano](https://github.com/TruckerMatt/webnano))
  - [WebNano Web & Mobile PWA](https://webnano-wallet.betatestermatt.workers.dev) exact-raw popup
  - `nano:` deep link (**Open in Nano Wallet** — Natrium / Nautilus / Nault / WebNano Android APK)
  - Every invoice has a unique amount, exact to the last raw. Wallets must take it from the link or QR code; one that rounds to 6 decimals cannot be used
  - QR code + live `wss://ws.nano.to` confirmation listener + mobile auto-detect on return + manual 64-char block hash fallback
- **Pixel Inspector:** Inspect any pixel's color, painter address, payment method (`x402 v2 Direct` or `Prepaid Session`), timestamp, and `blocklattice.io` transaction link.

## Architecture

- **Storage (`CanvasDO` SQLite Durable Object):**
  - Stores the `1000 × 1000` canvas as 100 chunks (`100 × 100` bytes each, `10,000`-byte BLOB per touched chunk) in SQLite, plus `pixel_meta`, `stats`, and idempotent `paint_ops` (indexed and pruned).
  - Cold starts load only touched chunks into a `Uint8Array(1_000_000)` buffer; writes commit atomically in `transactionSync(...)` with rollback cache invalidation.
- **Real-Time Sync:**
  - Cloudflare **Hibernatable WebSockets** at `/api/ws` broadcast `{ type: "pixels", pixels, totalPlaced, online }` on every placement with a required same-origin `Origin` header, a 500-socket cap, 30 sockets per client address (per `/64` for IPv6), 100 per IPv6 `/48`, and 5s per-socket ping throttling. When a cap is reached, sockets silent for 3 minutes are closed. `Origin` stops other websites, not scripts, which can set any header; many addresses together can still fill the global cap.
  - `/api/canvas` sends an `ETag`, so an unchanged canvas is not copied or downloaded again.
- **Payments (`Nano402Ledger` SQLite Durable Object):**
  - Unmodified copy of the needed [Nano402](https://github.com/TruckerMatt/nano402) files in `src/nano402/` (Blake2b state-block hashing, stateless HMAC `x402` v2 challenges, multi-RPC failover, replay protection, and prepaid session metering).
  - `POST /api/pixels` validates request size (16 KB streaming UTF-8 cap), coordinates, palette bounds, and batch cap (`≤ 25`) **before** charging, and memoizes one `nano402` paywall per batch size so underpayment attacks (e.g., submitting a 1-pixel challenge for a 5-pixel batch) are rejected with `402`.
  - `GET /api/check-payment` returns a block hash only to the holder of the matching challenge or top-up intent token, sent in the `X-Nano402-Challenge` header.
  - **Paid but not painted:** a direct payment whose paint failed can be sent again with the same proof for 7 days after the invoice was issued; it paints once, because the canvas accepts each payment hash only once. The page keeps such a payment in the browser and offers to paint it again. A failed prepaid paint is cancelled on the canvas and refunded once. If the canvas cannot be reached even for that, the refund is made anyway, so in rare cases a pixel may be both painted and refunded. The refund carries an operation id, so it can be repeated without paying twice; only if the ledger does not confirm any of three attempts may it be missing.
- **Edge Security:**
  - Strict Content-Security-Policy in `src/web/_headers`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, zero `innerHTML` with dynamic data, fail-closed `postMessage` origin & source checks.

## Payment Verification

`NANO_RPC_URL` lists several nodes, and two of them must agree on a payment by default. Set `NANO_RPC_MIN_AGREEMENT` to change that; it cannot be higher than the number of nodes. If too few nodes answer, payments get `503` and can be sent again.

## Updating a Deployment

- `SESSION_SECRET` and `CHALLENGE_SECRET` must have at least 16 characters and not be an example value. Otherwise payments and sessions answer with `500`. Check this before you deploy: replacing the secret ends all prepaid sessions (see nano402's README).
- `NANO402_AUDIENCE` in `wrangler.toml` names this site in payment challenges. Give each site its own name and keep it: changing it invalidates open invoices.
- Invoices issued by the first release are accepted until they expire, but not later. Prepaid sessions keep working.

## Updating Nano402

`src/nano402/` must not be edited here. `npm run check:nano402` (also run in CI) compares it with the hashes in `src/nano402/manifest.json`. To update it from a local clone of nano402, use a committed version:

```bash
node scripts/nano402.mjs sync ../nano402 [commit]
```

## Local Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

To run locally with Wrangler, copy `.dev.vars.example` to `.dev.vars`, set a random `SESSION_SECRET` (example values and fewer than 16 characters are refused), and run:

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
