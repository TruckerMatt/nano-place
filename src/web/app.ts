import { createNano402BrowserFetch, type WebNanoProvider } from "../nano402/widget";
import { watchAccountConfirmations } from "../nano402/ws-listener";
import { isValidBlockHash, rawToXno, xnoToRaw } from "../nano402/x402";
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  MAX_BATCH_PIXELS,
  PALETTE,
  PIXEL_PRICE_RAW,
  TOTAL_PIXELS,
  priceXnoForPixelCount,
  type PixelInput,
} from "../palette";
import { openLiveSocket } from "./live-socket";
import { PaidProofs } from "./paid-proofs";
import { renewSession, sessionExpiry, shouldRenewSession } from "./session-renewal";

type Mode = "single" | "batch" | "inspect";

interface SessionState {
  token: string;
  balanceRaw: string;
}

interface TopupIntent {
  intentToken: string;
  payTo: string;
  amountRaw: string;
  amountXno: string;
  nanoUri: string;
  wsUrl?: string;
  expiresAt: number;
}

const SESSION_STORAGE_KEY = "nano_place_session_v1";
const WEB_WALLET_URL = "https://webnano-wallet.betatestermatt.workers.dev";
const WEB_WALLET_ORIGIN = new URL(WEB_WALLET_URL).origin;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 40;
const DRAG_THRESHOLD_PX = 5;
const BLOCK_HASH_RE = /^[0-9A-Fa-f]{64}$/;
const TOPUP_TERMINAL_ERROR_CODES = new Set([
  "CHALLENGE_EXPIRED",
  "CHALLENGE_REDEEMED",
  "CHALLENGE_INVALID",
  "CHALLENGE_MISMATCH",
  "INTENT_EXPIRED",
  "INTENT_REDEEMED",
  "INTENT_INVALID",
  "INTENT_SESSION_MISMATCH",
]);
const TOPUP_REJECTED_HASH_CODES = new Set([
  "BLOCK_TOO_OLD",
  "AMOUNT_MISMATCH",
  "DESTINATION_MISMATCH",
  "WRONG_SUBTYPE",
  "BLOCK_REPLAY",
  "INVALID_PROOF",
  "BLOCK_MISMATCH",
  "INSUFFICIENT_AMOUNT",
  "TIMESTAMP_INVALID",
  "AMOUNT_UNVERIFIABLE",
]);

function getEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required element #${id}`);
  return el as T;
}

function getWebNano(): WebNanoProvider | null {
  const candidate = (window as unknown as { nano?: WebNanoProvider }).nano;
  if (candidate && candidate.isWebNano && typeof candidate.send === "function") {
    return candidate;
  }
  return null;
}

function randomReqId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function loadStoredSession(): SessionState | null {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SessionState>;
    if (
      typeof parsed.token === "string" &&
      parsed.token.length > 0 &&
      typeof parsed.balanceRaw === "string" &&
      /^\d+$/.test(parsed.balanceRaw)
    ) {
      return { token: parsed.token, balanceRaw: parsed.balanceRaw };
    }
    return null;
  } catch {
    return null;
  }
}

function saveStoredSession(state: SessionState | null): void {
  try {
    if (!state) {
      localStorage.removeItem(SESSION_STORAGE_KEY);
    } else {
      localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(state));
    }
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

function truncateAddress(addr: string): string {
  if (addr.length <= 20) return addr;
  return `${addr.slice(0, 12)}…${addr.slice(-8)}`;
}

// DOM references
const board = getEl<HTMLCanvasElement>("board");
const boardCtx = board.getContext("2d")!;
const minimap = getEl<HTMLCanvasElement>("minimap");
const minimapCtx = minimap.getContext("2d")!;
const loadingOverlay = getEl<HTMLDivElement>("loading-overlay");
const toastEl = getEl<HTMLDivElement>("toast");
const coordBtn = getEl<HTMLButtonElement>("coord-btn");
const liveDot = getEl<HTMLSpanElement>("live-dot");
const onlineCountEl = getEl<HTMLSpanElement>("online-count");
const placedCountEl = getEl<HTMLSpanElement>("placed-count");
const sessionBtn = getEl<HTMLButtonElement>("session-btn");
const exportBtn = getEl<HTMLButtonElement>("export-btn");
const zoomInBtn = getEl<HTMLButtonElement>("zoom-in");
const zoomOutBtn = getEl<HTMLButtonElement>("zoom-out");
const zoomResetBtn = getEl<HTMLButtonElement>("zoom-reset");

const singleBar = getEl<HTMLDivElement>("single-bar");
const singleSwatch = getEl<HTMLSpanElement>("single-swatch");
const singleLabel = getEl<HTMLSpanElement>("single-label");
const singlePaintBtn = getEl<HTMLButtonElement>("single-paint-btn");
const singleCancelBtn = getEl<HTMLButtonElement>("single-cancel-btn");

const batchBar = getEl<HTMLDivElement>("batch-bar");
const batchLabel = getEl<HTMLSpanElement>("batch-label");
const batchUndoBtn = getEl<HTMLButtonElement>("batch-undo-btn");
const batchClearBtn = getEl<HTMLButtonElement>("batch-clear-btn");
const batchPaintBtn = getEl<HTMLButtonElement>("batch-paint-btn");

const paidBar = getEl<HTMLDivElement>("paid-bar");
const paidLabel = getEl<HTMLSpanElement>("paid-label");
const paidRetryBtn = getEl<HTMLButtonElement>("paid-retry-btn");

const inspectorCard = getEl<HTMLElement>("inspector-card");
const inspSwatch = getEl<HTMLSpanElement>("insp-swatch");
const inspCoords = getEl<HTMLElement>("insp-coords");
const inspColor = getEl<HTMLElement>("insp-color");
const inspPayer = getEl<HTMLElement>("insp-payer");
const inspMethod = getEl<HTMLElement>("insp-method");
const inspTime = getEl<HTMLElement>("insp-time");
const inspTxLink = getEl<HTMLAnchorElement>("insp-tx-link");
const inspCloseBtn = getEl<HTMLButtonElement>("insp-close-btn");

const instantToggle = getEl<HTMLInputElement>("instant-toggle");
const activeSwatch = getEl<HTMLSpanElement>("active-swatch");
const activeColorName = getEl<HTMLSpanElement>("active-color-name");
const paletteGrid = getEl<HTMLDivElement>("palette-grid");

// Session modal DOM
const sessionModal = getEl<HTMLDivElement>("session-modal");
const sessionCloseBtn = getEl<HTMLButtonElement>("session-close-btn");
const modalBalanceXno = getEl<HTMLDivElement>("modal-balance-xno");
const modalBalancePx = getEl<HTMLDivElement>("modal-balance-px");
const modalSessionExpiry = getEl<HTMLParagraphElement>("modal-session-expiry");
const sessionClearBtn = getEl<HTMLButtonElement>("session-clear-btn");
const customTopupForm = getEl<HTMLFormElement>("custom-topup-form");
const customTopupInput = getEl<HTMLInputElement>("custom-topup-input");
const createIntentBtn = getEl<HTMLButtonElement>("create-intent-btn");
const topupPanel = getEl<HTMLDivElement>("topup-panel");
const topupAmountDisplay = getEl<HTMLDivElement>("topup-amount-display");
const topupWebNanoBtn = getEl<HTMLButtonElement>("topup-webnano-btn");
const topupWebWalletBtn = getEl<HTMLButtonElement>("topup-webwallet-btn");
const topupQrImg = getEl<HTMLImageElement>("topup-qr-img");
const topupWalletLink = getEl<HTMLAnchorElement>("topup-wallet-link");
const topupCopyAmtBtn = getEl<HTMLButtonElement>("topup-copy-amt-btn");
const topupStatus = getEl<HTMLParagraphElement>("topup-status");
const topupHashForm = getEl<HTMLFormElement>("topup-hash-form");
const topupHashInput = getEl<HTMLInputElement>("topup-hash-input");
const topupVerifyBtn = getEl<HTMLButtonElement>("topup-verify-btn");
const topupError = getEl<HTMLParagraphElement>("topup-error");

// Offscreen 1000x1000 canvas buffer
const offscreen = document.createElement("canvas");
offscreen.width = CANVAS_WIDTH;
offscreen.height = CANVAS_HEIGHT;
const offCtx = offscreen.getContext("2d")!;
const imageData = offCtx.createImageData(CANVAS_WIDTH, CANVAS_HEIGHT);
const pixelIndices = new Uint8Array(TOTAL_PIXELS);

// App state
let mode: Mode = "single";
let selectedColor = 20; // Nano Blue (#209CE9)
let selectedSingle: { x: number; y: number } | null = null;
const draftMap = new Map<number, PixelInput>();
let hoverPixel: { x: number; y: number } | null = null;
let totalPlaced = 0;
let onlineCount = 0;
let sessionState: SessionState | null = loadStoredSession();
let isPainting = false;
let toastTimer: number | null = null;
let renderScheduled = false;

// Camera (world coordinate at viewport center)
let camX = 500;
let camY = 500;
let zoom = 2;
let viewWidth = window.innerWidth;
let viewHeight = window.innerHeight;
let dpr = Math.min(window.devicePixelRatio || 1, 2);

// Parse URL params /?x=500&y=500&z=12
{
  const params = new URLSearchParams(window.location.search);
  const px = Number(params.get("x"));
  const py = Number(params.get("y"));
  const pz = Number(params.get("z"));
  if (Number.isFinite(px) && px >= 0 && px < CANVAS_WIDTH) camX = px;
  if (Number.isFinite(py) && py >= 0 && py < CANVAS_HEIGHT) camY = py;
  if (Number.isFinite(pz) && pz >= MIN_ZOOM && pz <= MAX_ZOOM) zoom = pz;
}

function openPaidProofs(): PaidProofs {
  try {
    return new PaidProofs(window.localStorage);
  } catch {
    return new PaidProofs(null);
  }
}
const paidProofs = openPaidProofs();
const paintFetch = paidProofs.track((input, init) => fetch(input, init));

const nano402Fetch = createNano402BrowserFetch({
  fetchImpl: paintFetch,
  pollUrl: "/api/check-payment",
  webWalletUrl: WEB_WALLET_URL,
  title: "Pay for Pixels (Nano)",
});

function showToast(message: string, kind: "ok" | "err" | "info" = "info", durationMs = 2800): void {
  toastEl.textContent = message;
  toastEl.className = kind === "info" ? "toast" : `toast ${kind}`;
  toastEl.hidden = false;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.hidden = true;
    toastTimer = null;
  }, durationMs);
}

function updateStatsUi(): void {
  onlineCountEl.textContent = `${onlineCount.toLocaleString()} online`;
  placedCountEl.textContent = `${totalPlaced.toLocaleString()} px`;
}

function updateCoordUi(): void {
  const target = hoverPixel ?? { x: Math.floor(camX), y: Math.floor(camY) };
  const clampedX = Math.max(0, Math.min(CANVAS_WIDTH - 1, target.x));
  const clampedY = Math.max(0, Math.min(CANVAS_HEIGHT - 1, target.y));
  coordBtn.textContent = `(${clampedX}, ${clampedY}) · ${zoom < 10 ? zoom.toFixed(1) : Math.round(zoom)}×`;
}

function sessionCreditsCount(): bigint {
  if (!sessionState) return 0n;
  try {
    return BigInt(sessionState.balanceRaw) / PIXEL_PRICE_RAW;
  } catch {
    return 0n;
  }
}

function updateSessionUi(): void {
  const credits = sessionCreditsCount();
  sessionBtn.textContent = `Prepaid: ${credits.toString()} px`;
  sessionBtn.classList.toggle("funded", credits > 0n);

  if (sessionState) {
    modalBalanceXno.textContent = `${rawToXno(sessionState.balanceRaw)} XNO`;
    modalBalancePx.textContent = `${credits.toString()} pixels available`;
    const expiry = sessionExpiry(sessionState.token);
    modalSessionExpiry.hidden = expiry === null;
    if (expiry !== null) {
      const date = new Date(expiry * 1000).toLocaleString();
      modalSessionExpiry.textContent =
        expiry <= Date.now() / 1000
          ? `Access to this balance expired on ${date}. Reopen this page within 30 days of that to renew it.`
          : `Use this balance, or visit this page in this browser, before ${date}. After that it can be renewed for 30 more days, then it may be lost.`;
    }
    sessionClearBtn.hidden = false;
  } else {
    modalBalanceXno.textContent = "0.0000 XNO";
    modalBalancePx.textContent = "0 pixels available";
    modalSessionExpiry.hidden = true;
    sessionClearBtn.hidden = true;
  }
}

function setSession(state: SessionState | null): void {
  sessionState = state;
  saveStoredSession(state);
  updateSessionUi();
}

/** Swaps the session token for a fresh one. Deletes it only if the server rejects it for good. */
async function renewStoredSession(): Promise<"renewed" | "rejected" | "unavailable"> {
  if (!sessionState) return "rejected";
  const sentToken = sessionState.token;
  const result = await renewSession(sentToken, (input, init) => fetch(input, init));
  if (!sessionState || sessionState.token !== sentToken) return "unavailable";
  if (result.status === "renewed") {
    setSession({ token: result.token, balanceRaw: result.balanceRaw });
  } else if (result.status === "rejected") {
    setSession(null);
  }
  return result.status;
}

function updateSelectionUi(): void {
  if (mode === "single" && selectedSingle) {
    const col = PALETTE[selectedColor];
    singleSwatch.style.backgroundColor = col.hex;
    singleLabel.textContent = `(${selectedSingle.x}, ${selectedSingle.y})`;
    const hasCredit = sessionCreditsCount() >= 1n;
    singlePaintBtn.textContent = hasCredit
      ? "Paint (Prepaid)"
      : "Paint · 0.0001 XNO";
    singleBar.hidden = false;
  } else {
    singleBar.hidden = true;
  }

  if (mode === "batch" && draftMap.size > 0) {
    const count = draftMap.size;
    batchLabel.textContent = `${count} / ${MAX_BATCH_PIXELS} drafted`;
    const hasCredit = sessionCreditsCount() >= BigInt(count);
    batchPaintBtn.textContent = hasCredit
      ? `Paint ${count} px (Prepaid)`
      : `Paint ${count} px · ${priceXnoForPixelCount(count)} XNO`;
    batchBar.hidden = false;
  } else {
    batchBar.hidden = true;
  }
}

function setSelectedColor(index: number): void {
  selectedColor = Math.max(0, Math.min(PALETTE.length - 1, index));
  const color = PALETTE[selectedColor];
  activeSwatch.style.backgroundColor = color.hex;
  activeColorName.textContent = color.name;
  for (const btn of paletteGrid.querySelectorAll<HTMLButtonElement>(".color-swatch")) {
    const idx = Number(btn.dataset.index);
    btn.classList.toggle("selected", idx === selectedColor);
    btn.setAttribute("aria-pressed", idx === selectedColor ? "true" : "false");
  }
  updateSelectionUi();
  scheduleRender();
}

function buildPalette(): void {
  const frag = document.createDocumentFragment();
  for (const color of PALETTE) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "color-swatch";
    btn.dataset.index = String(color.index);
    btn.style.backgroundColor = color.hex;
    btn.title = `${color.name} (${color.hex})`;
    btn.setAttribute("aria-label", color.name);
    btn.addEventListener("click", () => setSelectedColor(color.index));
    frag.appendChild(btn);
  }
  paletteGrid.appendChild(frag);
  setSelectedColor(selectedColor);
}

function writePixelToBuffers(x: number, y: number, c: number): void {
  const idx = y * CANVAS_WIDTH + x;
  pixelIndices[idx] = c;
  const col = PALETTE[c] ?? PALETTE[0];
  const off = idx * 4;
  imageData.data[off] = col.r;
  imageData.data[off + 1] = col.g;
  imageData.data[off + 2] = col.b;
  imageData.data[off + 3] = 255;
}

function applyFullSnapshot(buf: Uint8Array): void {
  if (buf.length !== TOTAL_PIXELS) {
    throw new Error(`Unexpected canvas snapshot size: ${buf.length}`);
  }
  const len = TOTAL_PIXELS;
  for (let i = 0; i < len; i++) {
    const c = buf[i] < PALETTE.length ? buf[i] : 0;
    pixelIndices[i] = c;
    const col = PALETTE[c];
    const off = i * 4;
    imageData.data[off] = col.r;
    imageData.data[off + 1] = col.g;
    imageData.data[off + 2] = col.b;
    imageData.data[off + 3] = 255;
  }
  offCtx.putImageData(imageData, 0, 0);
  drawMinimap();
  scheduleRender();
}

function applyPixelUpdates(updates: PixelInput[]): void {
  if (updates.length === 0) return;
  let minX = CANVAS_WIDTH;
  let minY = CANVAS_HEIGHT;
  let maxX = 0;
  let maxY = 0;
  for (const p of updates) {
    if (
      !Number.isInteger(p.x) ||
      !Number.isInteger(p.y) ||
      !Number.isInteger(p.c) ||
      p.x < 0 ||
      p.x >= CANVAS_WIDTH ||
      p.y < 0 ||
      p.y >= CANVAS_HEIGHT ||
      p.c < 0 ||
      p.c >= PALETTE.length
    ) {
      continue;
    }
    writePixelToBuffers(p.x, p.y, p.c);
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  if (minX <= maxX && minY <= maxY) {
    offCtx.putImageData(imageData, 0, 0, minX, minY, maxX - minX + 1, maxY - minY + 1);
    drawMinimap();
    scheduleRender();
  }
}

function clampCamera(): void {
  camX = Math.max(0, Math.min(CANVAS_WIDTH, camX));
  camY = Math.max(0, Math.min(CANVAS_HEIGHT, camY));
  zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
}

function screenToWorld(clientX: number, clientY: number): { x: number; y: number } {
  const rect = board.getBoundingClientRect();
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;
  return {
    x: camX + (sx - viewWidth / 2) / zoom,
    y: camY + (sy - viewHeight / 2) / zoom,
  };
}

function worldToPixel(wx: number, wy: number): { x: number; y: number } | null {
  const x = Math.floor(wx);
  const y = Math.floor(wy);
  if (x < 0 || x >= CANVAS_WIDTH || y < 0 || y >= CANVAS_HEIGHT) return null;
  return { x, y };
}

function drawMinimap(): void {
  const w = minimap.width;
  const h = minimap.height;
  minimapCtx.imageSmoothingEnabled = false;
  minimapCtx.fillStyle = "#ffffff";
  minimapCtx.fillRect(0, 0, w, h);
  minimapCtx.drawImage(offscreen, 0, 0, w, h);

  // Draw current viewport box
  const left = (camX - viewWidth / 2 / zoom) * (w / CANVAS_WIDTH);
  const top = (camY - viewHeight / 2 / zoom) * (h / CANVAS_HEIGHT);
  const boxW = (viewWidth / zoom) * (w / CANVAS_WIDTH);
  const boxH = (viewHeight / zoom) * (h / CANVAS_HEIGHT);
  minimapCtx.strokeStyle = "#209ce9";
  minimapCtx.lineWidth = 1.5;
  minimapCtx.strokeRect(
    Math.max(0, left),
    Math.max(0, top),
    Math.max(3, Math.min(w, boxW)),
    Math.max(3, Math.min(h, boxH))
  );
}

function scheduleRender(): void {
  if (renderScheduled) return;
  renderScheduled = true;
  window.requestAnimationFrame(() => {
    renderScheduled = false;
    render();
  });
}

function render(): void {
  boardCtx.save();
  boardCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  boardCtx.fillStyle = "#070b14";
  boardCtx.fillRect(0, 0, viewWidth, viewHeight);

  const originX = viewWidth / 2 - camX * zoom;
  const originY = viewHeight / 2 - camY * zoom;

  // Outer shadow border around 1000x1000 board
  boardCtx.fillStyle = "rgba(32, 156, 233, 0.25)";
  boardCtx.fillRect(
    originX - 2,
    originY - 2,
    CANVAS_WIDTH * zoom + 4,
    CANVAS_HEIGHT * zoom + 4
  );

  // Crisp pixelated canvas
  boardCtx.imageSmoothingEnabled = false;
  boardCtx.drawImage(
    offscreen,
    originX,
    originY,
    CANVAS_WIDTH * zoom,
    CANVAS_HEIGHT * zoom
  );

  // Subtle gridlines when zoomed in deeply
  if (zoom >= 10) {
    const startX = Math.max(0, Math.floor(-originX / zoom));
    const endX = Math.min(CANVAS_WIDTH, Math.ceil((viewWidth - originX) / zoom));
    const startY = Math.max(0, Math.floor(-originY / zoom));
    const endY = Math.min(CANVAS_HEIGHT, Math.ceil((viewHeight - originY) / zoom));
    boardCtx.strokeStyle = "rgba(15, 23, 42, 0.2)";
    boardCtx.lineWidth = 1;
    boardCtx.beginPath();
    for (let x = startX; x <= endX; x++) {
      const sx = originX + x * zoom;
      boardCtx.moveTo(sx, originY + startY * zoom);
      boardCtx.lineTo(sx, originY + endY * zoom);
    }
    for (let y = startY; y <= endY; y++) {
      const sy = originY + y * zoom;
      boardCtx.moveTo(originX + startX * zoom, sy);
      boardCtx.lineTo(originX + endX * zoom, sy);
    }
    boardCtx.stroke();
  }

  // Draft batch preview
  if (draftMap.size > 0) {
    for (const p of draftMap.values()) {
      const sx = originX + p.x * zoom;
      const sy = originY + p.y * zoom;
      boardCtx.fillStyle = PALETTE[p.c].hex;
      boardCtx.fillRect(sx, sy, zoom, zoom);
      boardCtx.strokeStyle = "#ffffff";
      boardCtx.lineWidth = Math.max(1, Math.min(2.5, zoom * 0.12));
      boardCtx.strokeRect(sx + 0.5, sy + 0.5, Math.max(1, zoom - 1), Math.max(1, zoom - 1));
    }
  }

  // Selected single pixel preview
  if (mode === "single" && selectedSingle) {
    const sx = originX + selectedSingle.x * zoom;
    const sy = originY + selectedSingle.y * zoom;
    boardCtx.fillStyle = PALETTE[selectedColor].hex;
    boardCtx.fillRect(sx, sy, zoom, zoom);
    boardCtx.strokeStyle = "#000000";
    boardCtx.lineWidth = 3;
    boardCtx.strokeRect(sx, sy, zoom, zoom);
    boardCtx.strokeStyle = "#ffffff";
    boardCtx.lineWidth = 1.5;
    boardCtx.strokeRect(sx, sy, zoom, zoom);
  }

  // Hover crosshair
  if (hoverPixel) {
    const sx = originX + hoverPixel.x * zoom;
    const sy = originY + hoverPixel.y * zoom;
    boardCtx.strokeStyle = "rgba(32, 156, 233, 0.9)";
    boardCtx.lineWidth = 1.5;
    boardCtx.strokeRect(sx, sy, zoom, zoom);
  }

  boardCtx.restore();
  drawMinimap();
}

function resizeCanvas(): void {
  viewWidth = window.innerWidth;
  viewHeight = window.innerHeight;
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  board.width = Math.max(1, Math.floor(viewWidth * dpr));
  board.height = Math.max(1, Math.floor(viewHeight * dpr));
  board.style.width = `${viewWidth}px`;
  board.style.height = `${viewHeight}px`;
  scheduleRender();
}

// Painting & Inspection
async function readError(res: Response): Promise<string> {
  try {
    const err = (await res.json()) as { error?: string };
    if (err.error) return err.error;
  } catch {
    // Fallback message
  }
  return `Paint failed (HTTP ${res.status})`;
}

/** Offers a payment that the server accepted but could not paint yet. */
function updatePaidUi(): void {
  const proof = paidProofs.next();
  paidBar.hidden = proof === null || isPainting;
  paidRetryBtn.disabled = isPainting;
  if (proof) {
    const until = new Date(proof.expiresAt * 1000).toLocaleString([], {
      dateStyle: "medium",
      timeStyle: "short",
    });
    paidLabel.textContent = `Your last payment is not painted yet. Try again until ${until}.`;
  }
}

/** Sends the stored proof again. Never asks for another payment. */
async function retryPaidPaint(): Promise<void> {
  const proof = paidProofs.next();
  if (!proof || isPainting) {
    updatePaidUi();
    return;
  }
  isPainting = true;
  updatePaidUi();
  try {
    const res = await paintFetch("/api/pixels", {
      method: "POST",
      headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": proof.signature },
      body: proof.body,
    });
    if (res.ok) {
      await showPainted(res, (JSON.parse(proof.body) as { pixels: PixelInput[] }).pixels);
    } else {
      showToast(await readError(res), "err", 5000);
    }
  } catch {
    showToast("Network error. Your payment is kept, try again.", "err", 5000);
  } finally {
    isPainting = false;
    updatePaidUi();
  }
}

async function showPainted(res: Response, pixels: PixelInput[]): Promise<void> {
  const data = (await res.json()) as {
    placed?: PixelInput[];
    totalPlaced?: number;
    online?: number;
  };
  if (Array.isArray(data.placed)) {
    applyPixelUpdates(data.placed);
  }
  if (typeof data.totalPlaced === "number") totalPlaced = data.totalPlaced;
  if (typeof data.online === "number") onlineCount = data.online;
  updateStatsUi();
  showToast(
    pixels.length === 1
      ? `Painted (${pixels[0].x}, ${pixels[0].y})!`
      : `Painted ${pixels.length} pixels!`,
    "ok"
  );
}

async function submitPixels(pixels: PixelInput[]): Promise<boolean> {
  if (isPainting || pixels.length === 0) return false;
  isPainting = true;
  updatePaidUi();
  singlePaintBtn.disabled = true;
  batchPaintBtn.disabled = true;

  const expiry = sessionState ? sessionExpiry(sessionState.token) : null;
  if (expiry !== null && expiry <= Date.now() / 1000) await renewStoredSession();

  const neededRaw = BigInt(pixels.length) * PIXEL_PRICE_RAW;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const sentToken = sessionState?.token ?? null;
  const usingSession =
    sessionState !== null && BigInt(sessionState.balanceRaw) >= neededRaw;
  if (usingSession && sessionState) {
    headers.Authorization = `Bearer ${sessionState.token}`;
  }

  try {
    const res = await nano402Fetch("/api/pixels", {
      method: "POST",
      headers,
      body: JSON.stringify({ pixels }),
    });

    const newBalance = res.headers.get("X-Nano402-Balance-Raw");
    if (
      newBalance &&
      /^\d+$/.test(newBalance) &&
      sessionState &&
      sessionState.token === sentToken
    ) {
      sessionState = { token: sessionState.token, balanceRaw: newBalance };
      saveStoredSession(sessionState);
      updateSessionUi();
    }

    if (!res.ok) {
      showToast(await readError(res), "err", 3500);
      return false;
    }

    await showPainted(res, pixels);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Payment cancelled";
    if (!/cancelled/i.test(msg)) {
      showToast(msg, "err", 3500);
    }
    return false;
  } finally {
    isPainting = false;
    singlePaintBtn.disabled = false;
    batchPaintBtn.disabled = false;
    updatePaidUi();
    updateSelectionUi();
  }
}

async function inspectPixel(x: number, y: number): Promise<void> {
  try {
    const res = await fetch(`/api/pixel?x=${x}&y=${y}`);
    if (!res.ok) return;
    const info = (await res.json()) as {
      x: number;
      y: number;
      color: number;
      payer: string | null;
      tx: string | null;
      paidVia: string | null;
      updatedAt: number | null;
    };
    const col = PALETTE[info.color] ?? PALETTE[0];
    inspSwatch.style.backgroundColor = col.hex;
    inspCoords.textContent = `(${info.x}, ${info.y})`;
    inspColor.textContent = `${col.name} (${col.hex})`;
    inspPayer.textContent = info.payer ? truncateAddress(info.payer) : "Unpainted";
    inspPayer.title = info.payer ?? "";
    inspMethod.textContent =
      info.paidVia === "session"
        ? "Prepaid Session"
        : info.paidVia === "x402"
          ? "x402 v2 Direct"
          : "—";
    inspTime.textContent = info.updatedAt
      ? new Date(info.updatedAt * 1000).toLocaleString()
      : "—";
    if (info.tx && BLOCK_HASH_RE.test(info.tx)) {
      inspTxLink.href = `https://blocklattice.io/block/${encodeURIComponent(info.tx.toUpperCase())}`;
      inspTxLink.hidden = false;
    } else {
      inspTxLink.hidden = true;
    }
    inspectorCard.hidden = false;
  } catch {
    showToast("Could not inspect pixel", "err");
  }
}

function handleCanvasTap(clientX: number, clientY: number, shiftKey: boolean): void {
  const world = screenToWorld(clientX, clientY);
  const px = worldToPixel(world.x, world.y);
  if (!px) return;

  if (shiftKey || mode === "inspect") {
    void inspectPixel(px.x, px.y);
    return;
  }

  if (mode === "batch") {
    const key = px.y * CANVAS_WIDTH + px.x;
    const existing = draftMap.get(key);
    if (existing && existing.c === selectedColor) {
      draftMap.delete(key);
    } else if (!existing && draftMap.size >= MAX_BATCH_PIXELS) {
      showToast(`Stamp draft limit is ${MAX_BATCH_PIXELS} pixels per transaction`, "err");
      return;
    } else {
      if (existing) draftMap.delete(key);
      draftMap.set(key, { x: px.x, y: px.y, c: selectedColor });
    }
    updateSelectionUi();
    scheduleRender();
    return;
  }

  // Single pixel mode
  if (instantToggle.checked && sessionCreditsCount() >= 1n) {
    void submitPixels([{ x: px.x, y: px.y, c: selectedColor }]);
    return;
  }

  selectedSingle = px;
  updateSelectionUi();
  scheduleRender();
}

// Pointer / Touch / Wheel navigation
const activePointers = new Map<number, { x: number; y: number }>();
let pointerDownPos: { x: number; y: number } | null = null;
let didDrag = false;
let lastPinchDist = 0;

board.addEventListener("pointerdown", (evt) => {
  if (evt.button === 2) return;
  board.setPointerCapture(evt.pointerId);
  activePointers.set(evt.pointerId, { x: evt.clientX, y: evt.clientY });
  if (activePointers.size === 1) {
    pointerDownPos = { x: evt.clientX, y: evt.clientY };
    didDrag = false;
  } else if (activePointers.size === 2) {
    didDrag = true;
    const pts = Array.from(activePointers.values());
    lastPinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
  }
});

board.addEventListener("pointermove", (evt) => {
  const prev = activePointers.get(evt.pointerId);
  if (prev) {
    if (activePointers.size === 1) {
      const dx = evt.clientX - prev.x;
      const dy = evt.clientY - prev.y;
      if (
        pointerDownPos &&
        Math.hypot(evt.clientX - pointerDownPos.x, evt.clientY - pointerDownPos.y) >
          DRAG_THRESHOLD_PX
      ) {
        didDrag = true;
      }
      if (didDrag) {
        camX -= dx / zoom;
        camY -= dy / zoom;
        clampCamera();
        updateCoordUi();
        scheduleRender();
      }
    } else if (activePointers.size === 2) {
      activePointers.set(evt.pointerId, { x: evt.clientX, y: evt.clientY });
      const pts = Array.from(activePointers.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (lastPinchDist > 0 && dist > 0) {
        const midX = (pts[0].x + pts[1].x) / 2;
        const midY = (pts[0].y + pts[1].y) / 2;
        const before = screenToWorld(midX, midY);
        zoom = zoom * (dist / lastPinchDist);
        clampCamera();
        const after = screenToWorld(midX, midY);
        camX += before.x - after.x;
        camY += before.y - after.y;
        clampCamera();
        updateCoordUi();
        scheduleRender();
      }
      lastPinchDist = dist;
    }
    activePointers.set(evt.pointerId, { x: evt.clientX, y: evt.clientY });
  }

  const world = screenToWorld(evt.clientX, evt.clientY);
  hoverPixel = worldToPixel(world.x, world.y);
  updateCoordUi();
  scheduleRender();
});

const endPointer = (evt: PointerEvent, allowTap: boolean) => {
  const wasSingle = activePointers.size === 1;
  activePointers.delete(evt.pointerId);
  if (activePointers.size < 2) lastPinchDist = 0;
  if (allowTap && wasSingle && !didDrag) {
    handleCanvasTap(evt.clientX, evt.clientY, evt.shiftKey);
  }
};

board.addEventListener("pointerup", (evt) => endPointer(evt, true));
board.addEventListener("pointercancel", (evt) => endPointer(evt, false));
board.addEventListener("pointerleave", () => {
  hoverPixel = null;
  updateCoordUi();
  scheduleRender();
});

board.addEventListener("contextmenu", (evt) => {
  evt.preventDefault();
  const world = screenToWorld(evt.clientX, evt.clientY);
  const px = worldToPixel(world.x, world.y);
  if (px) void inspectPixel(px.x, px.y);
});

board.addEventListener(
  "wheel",
  (evt) => {
    evt.preventDefault();
    const before = screenToWorld(evt.clientX, evt.clientY);
    const factor = evt.deltaY < 0 ? 1.18 : 1 / 1.18;
    zoom *= factor;
    clampCamera();
    const after = screenToWorld(evt.clientX, evt.clientY);
    camX += before.x - after.x;
    camY += before.y - after.y;
    clampCamera();
    updateCoordUi();
    scheduleRender();
  },
  { passive: false }
);

// Minimap click/drag jump
const jumpFromMinimap = (evt: PointerEvent) => {
  const rect = minimap.getBoundingClientRect();
  const nx = Math.max(0, Math.min(1, (evt.clientX - rect.left) / rect.width));
  const ny = Math.max(0, Math.min(1, (evt.clientY - rect.top) / rect.height));
  camX = nx * CANVAS_WIDTH;
  camY = ny * CANVAS_HEIGHT;
  clampCamera();
  updateCoordUi();
  scheduleRender();
};
let minimapDragging = false;
minimap.addEventListener("pointerdown", (evt) => {
  minimapDragging = true;
  minimap.setPointerCapture(evt.pointerId);
  jumpFromMinimap(evt);
});
minimap.addEventListener("pointermove", (evt) => {
  if (minimapDragging) jumpFromMinimap(evt);
});
minimap.addEventListener("pointerup", () => {
  minimapDragging = false;
});

// Controls wiring
zoomInBtn.addEventListener("click", () => {
  zoom *= 1.5;
  clampCamera();
  updateCoordUi();
  scheduleRender();
});
zoomOutBtn.addEventListener("click", () => {
  zoom /= 1.5;
  clampCamera();
  updateCoordUi();
  scheduleRender();
});
zoomResetBtn.addEventListener("click", () => {
  camX = 500;
  camY = 500;
  zoom = Math.max(MIN_ZOOM, Math.min(4, Math.min(viewWidth, viewHeight) / 1100));
  clampCamera();
  updateCoordUi();
  scheduleRender();
});

coordBtn.addEventListener("click", async () => {
  const url = `${window.location.origin}/?x=${Math.round(camX)}&y=${Math.round(camY)}&z=${Math.round(zoom * 10) / 10}`;
  window.history.replaceState(null, "", url);
  try {
    await navigator.clipboard.writeText(url);
    showToast("Copied link to these coordinates!", "ok");
  } catch {
    showToast(url, "info");
  }
});

exportBtn.addEventListener("click", () => {
  offscreen.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "nano-place.png";
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, "image/png");
});

for (const tab of document.querySelectorAll<HTMLButtonElement>(".mode-tab")) {
  tab.addEventListener("click", () => {
    const next = tab.dataset.mode as Mode;
    mode = next;
    for (const t of document.querySelectorAll<HTMLButtonElement>(".mode-tab")) {
      const active = t.dataset.mode === next;
      t.classList.toggle("active", active);
      t.setAttribute("aria-selected", active ? "true" : "false");
    }
    if (next !== "single") selectedSingle = null;
    updateSelectionUi();
    scheduleRender();
  });
}

singlePaintBtn.addEventListener("click", async () => {
  if (!selectedSingle) return;
  const ok = await submitPixels([{ x: selectedSingle.x, y: selectedSingle.y, c: selectedColor }]);
  if (ok) {
    selectedSingle = null;
    updateSelectionUi();
    scheduleRender();
  }
});

singleCancelBtn.addEventListener("click", () => {
  selectedSingle = null;
  updateSelectionUi();
  scheduleRender();
});

paidRetryBtn.addEventListener("click", () => void retryPaidPaint());

batchUndoBtn.addEventListener("click", () => {
  const keys = Array.from(draftMap.keys());
  if (keys.length === 0) return;
  draftMap.delete(keys[keys.length - 1]);
  updateSelectionUi();
  scheduleRender();
});

batchClearBtn.addEventListener("click", () => {
  draftMap.clear();
  updateSelectionUi();
  scheduleRender();
});

batchPaintBtn.addEventListener("click", async () => {
  const pixels = Array.from(draftMap.values());
  if (pixels.length === 0) return;
  const ok = await submitPixels(pixels);
  if (ok) {
    draftMap.clear();
    updateSelectionUi();
    scheduleRender();
  }
});

inspCloseBtn.addEventListener("click", () => {
  inspectorCard.hidden = true;
});

// Prepaid Paint Session Modal
let activeIntent: TopupIntent | null = null;
let sentTopupProof: string | null = null;
const rejectedTopupHashes = new Set<string>();
let stopTopupWs: (() => void) | null = null;
let topupPollTimer: number | null = null;
let topupPopup: Window | null = null;
let topupReqId: string | null = null;
let topupPopupTimer: number | null = null;
let topupVerifying = false;
let topupMessageHandler: ((evt: MessageEvent) => void) | null = null;

function stopTopupListeners(): void {
  if (stopTopupWs) {
    stopTopupWs();
    stopTopupWs = null;
  }
  if (topupPollTimer !== null) {
    window.clearInterval(topupPollTimer);
    topupPollTimer = null;
  }
  if (topupPopupTimer !== null) {
    window.clearInterval(topupPopupTimer);
    topupPopupTimer = null;
  }
  if (topupMessageHandler) {
    window.removeEventListener("message", topupMessageHandler);
    topupMessageHandler = null;
  }
  topupPopup = null;
  topupReqId = null;
}

function updateTopupButtonsUi(): void {
  topupWebNanoBtn.hidden = getWebNano() === null;
  topupWebNanoBtn.textContent = sentTopupProof
    ? "Retry Verification (Already Paid)"
    : "Pay with WebNano (1-Click)";
  topupWebWalletBtn.textContent = sentTopupProof
    ? "Retry Verification (Already Paid)"
    : "Pay with WebNano Web";
}

function startTopupListenersForActiveIntent(): void {
  stopTopupListeners();
  if (!activeIntent) return;
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec >= activeIntent.expiresAt) {
    topupStatus.textContent = "Top-up intent expired. Create a new one above.";
    return;
  }

  if (activeIntent.wsUrl && activeIntent.wsUrl.startsWith("wss://")) {
    const expectedAmt = BigInt(activeIntent.amountRaw);
    stopTopupWs = watchAccountConfirmations(
      activeIntent.wsUrl,
      activeIntent.payTo,
      (hash, amountRaw) => {
        if (sentTopupProof || topupVerifying) return;
        const upper = hash.toUpperCase();
        if (amountRaw === expectedAmt && !rejectedTopupHashes.has(upper)) {
          topupHashInput.value = upper;
          void verifyTopupHash(upper);
        }
      }
    );
  }

  topupPollTimer = window.setInterval(() => {
    void checkTopupPaymentPoll();
  }, 3500);
}

function openSessionModal(): void {
  sessionModal.hidden = false;
  updateSessionUi();
  updateTopupButtonsUi();
  if (activeIntent) {
    if (Math.floor(Date.now() / 1000) < activeIntent.expiresAt) {
      startTopupListenersForActiveIntent();
    } else {
      topupStatus.textContent = "Top-up intent expired. Create a new one above.";
    }
  }
}

function closeSessionModal(): void {
  sessionModal.hidden = true;
  stopTopupListeners();
}

async function verifyTopupHash(hash: string): Promise<void> {
  if (!activeIntent || topupVerifying) return;
  const cleanHash = hash.trim().toUpperCase();
  if (!isValidBlockHash(cleanHash)) {
    topupError.textContent = "Please enter a valid 64-character hex block hash.";
    return;
  }
  topupVerifying = true;
  topupVerifyBtn.disabled = true;
  topupWebNanoBtn.disabled = true;
  topupWebWalletBtn.disabled = true;
  topupError.textContent = "";
  topupStatus.textContent = "Verifying top-up on Nano ledger…";
  let terminalFailure = false;

  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (sessionState) {
      headers.Authorization = `Bearer ${sessionState.token}`;
    }
    const res = await fetch("/api/sessions/topup", {
      method: "POST",
      headers,
      body: JSON.stringify({
        hash: cleanHash,
        intentToken: activeIntent.intentToken,
      }),
    });
    let data: {
      token?: string;
      balanceRaw?: string;
      error?: string;
      code?: string;
    } = {};
    try {
      data = (await res.json()) as typeof data;
    } catch {
      data = {};
    }
    if (!res.ok || !data.token || !data.balanceRaw) {
      if (res.status === 401 && data.code === "INVALID_SESSION_TOKEN") {
        const outcome = await renewStoredSession();
        if (outcome === "renewed") {
          topupError.textContent = "Your session was renewed. Verify the payment again.";
        } else if (outcome === "unavailable") {
          topupError.textContent = "Your session has expired and cannot be renewed right now. Try again later.";
        } else {
          stopTopupListeners();
          topupError.textContent = "Your previous session expired and was cleared. Create a new top-up.";
          terminalFailure = true;
        }
      } else {
        topupError.textContent = data.error ?? `Top-up failed (HTTP ${res.status})`;
      }
      if (data.code && TOPUP_REJECTED_HASH_CODES.has(data.code)) {
        rejectedTopupHashes.add(cleanHash);
      }
      if (data.code && TOPUP_TERMINAL_ERROR_CODES.has(data.code)) {
        terminalFailure = true;
        stopTopupListeners();
        topupStatus.textContent = "This top-up intent is no longer valid. Create a new one above.";
      } else if (!terminalFailure) {
        topupStatus.textContent = sentTopupProof
          ? "Payment already sent — click Retry Verification above."
          : "Waiting for payment…";
      }
      return;
    }
    sessionState = { token: data.token, balanceRaw: data.balanceRaw };
    saveStoredSession(sessionState);
    updateSessionUi();
    updateSelectionUi();
    stopTopupListeners();
    activeIntent = null;
    sentTopupProof = null;
    rejectedTopupHashes.clear();
    topupPanel.hidden = true;
    topupHashInput.value = "";
    instantToggle.checked = true;
    showToast(`Session topped up! ${sessionCreditsCount()} pixels ready.`, "ok", 3500);
    closeSessionModal();
  } catch (err) {
    topupError.textContent = err instanceof Error ? err.message : "Network error";
    topupStatus.textContent = sentTopupProof
      ? "Payment already sent — click Retry Verification above."
      : "Waiting for payment…";
  } finally {
    topupVerifying = false;
    topupVerifyBtn.disabled = terminalFailure;
    topupWebNanoBtn.disabled = terminalFailure;
    topupWebWalletBtn.disabled = terminalFailure;
  }
}

async function checkTopupPaymentPoll(): Promise<void> {
  if (!activeIntent || topupVerifying || sessionModal.hidden || sentTopupProof) return;
  if (Math.floor(Date.now() / 1000) >= activeIntent.expiresAt) {
    stopTopupListeners();
    topupStatus.textContent = "Top-up intent expired. Create a new one above.";
    return;
  }
  try {
    const res = await fetch(
      "/api/check-payment",
      { headers: { "X-Nano402-Challenge": activeIntent.intentToken } }
    );
    if (!res.ok) return;
    const data = (await res.json()) as { found?: boolean; hash?: string };
    if (data.found === true && typeof data.hash === "string" && isValidBlockHash(data.hash)) {
      const upper = data.hash.toUpperCase();
      if (rejectedTopupHashes.has(upper)) return;
      topupHashInput.value = upper;
      await verifyTopupHash(upper);
    }
  } catch {
    // Retry on next tick
  }
}

async function createTopupIntent(amountXno: string): Promise<void> {
  stopTopupListeners();
  activeIntent = null;
  sentTopupProof = null;
  rejectedTopupHashes.clear();
  topupError.textContent = "";
  topupAmountDisplay.textContent = "";
  topupQrImg.removeAttribute("src");
  topupWalletLink.href = "#";
  topupWebNanoBtn.disabled = true;
  topupWebWalletBtn.disabled = true;
  topupVerifyBtn.disabled = true;
  createIntentBtn.disabled = true;

  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (sessionState) {
      headers.Authorization = `Bearer ${sessionState.token}`;
    }
    const res = await fetch("/api/sessions/topup/intent", {
      method: "POST",
      headers,
      body: JSON.stringify({ amountXno }),
    });
    let data: {
      intentToken?: string;
      payTo?: string;
      amountRaw?: string;
      amountXno?: string;
      nanoUri?: string;
      wsUrl?: string;
      expiresAt?: number;
      error?: string;
      code?: string;
    } = {};
    try {
      data = (await res.json()) as typeof data;
    } catch {
      data = {};
    }
    if (!res.ok || !data.intentToken || !data.payTo || !data.amountRaw || !data.amountXno || !data.nanoUri) {
      if (res.status === 401 && data.code === "INVALID_SESSION_TOKEN") {
        const outcome = await renewStoredSession();
        topupError.textContent =
          outcome === "renewed"
            ? "Your session was renewed. Click Create Top-Up again."
            : outcome === "unavailable"
              ? "Your session has expired and cannot be renewed right now. Try again later, or clear it to start a new one."
              : "Previous session expired and was cleared. Click Create Top-Up again.";
      } else {
        topupError.textContent = data.error ?? `Failed to create top-up (HTTP ${res.status})`;
      }
      topupStatus.textContent = "Could not create top-up intent.";
      topupPanel.hidden = false;
      return;
    }

    if (!data.nanoUri.startsWith("nano:")) {
      topupError.textContent = "Server returned an invalid Nano URI";
      topupPanel.hidden = false;
      return;
    }

    activeIntent = {
      intentToken: data.intentToken,
      payTo: data.payTo,
      amountRaw: data.amountRaw,
      amountXno: data.amountXno,
      nanoUri: data.nanoUri,
      wsUrl: data.wsUrl,
      expiresAt: data.expiresAt ?? Math.floor(Date.now() / 1000) + 300,
    };

    topupAmountDisplay.textContent = `Send EXACTLY ${activeIntent.amountXno} XNO`;
    topupWalletLink.href = activeIntent.nanoUri;
    topupQrImg.src = `/api/qr?uri=${encodeURIComponent(activeIntent.nanoUri)}`;
    topupWebNanoBtn.disabled = false;
    topupWebWalletBtn.disabled = false;
    topupVerifyBtn.disabled = false;
    updateTopupButtonsUi();
    topupHashInput.value = "";
    topupStatus.textContent = "Listening live for your Nano payment (auto-detects on return)…";
    topupPanel.hidden = false;

    startTopupListenersForActiveIntent();
  } catch (err) {
    topupError.textContent = err instanceof Error ? err.message : "Network error";
    topupPanel.hidden = false;
  } finally {
    createIntentBtn.disabled = false;
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && activeIntent && !sessionModal.hidden) {
    void checkTopupPaymentPoll();
  }
});

sessionBtn.addEventListener("click", openSessionModal);
sessionCloseBtn.addEventListener("click", closeSessionModal);
sessionModal.addEventListener("click", (evt) => {
  if (evt.target === sessionModal) closeSessionModal();
});

sessionClearBtn.addEventListener("click", () => {
  sessionState = null;
  saveStoredSession(null);
  instantToggle.checked = false;
  updateSessionUi();
  updateSelectionUi();
  showToast("Cleared local session token", "info");
});

for (const btn of document.querySelectorAll<HTMLButtonElement>(".preset-btn")) {
  btn.addEventListener("click", () => {
    const amt = btn.dataset.amount ?? "0.005";
    customTopupInput.value = amt;
    void createTopupIntent(amt);
  });
}

customTopupForm.addEventListener("submit", (evt) => {
  evt.preventDefault();
  const amt = customTopupInput.value.trim();
  try {
    xnoToRaw(amt);
  } catch {
    topupPanel.hidden = false;
    topupError.textContent = "Enter a valid XNO amount (e.g. 0.005).";
    return;
  }
  void createTopupIntent(amt);
});

topupCopyAmtBtn.addEventListener("click", async () => {
  if (!activeIntent) return;
  try {
    await navigator.clipboard.writeText(activeIntent.amountXno);
    topupCopyAmtBtn.textContent = "Copied!";
    window.setTimeout(() => {
      topupCopyAmtBtn.textContent = "Copy Exact Amount";
    }, 1500);
  } catch {
    showToast("Copy failed", "err");
  }
});

topupWebNanoBtn.addEventListener("click", async () => {
  const webNano = getWebNano();
  if (!activeIntent || !webNano) return;
  if (sentTopupProof) {
    await verifyTopupHash(sentTopupProof);
    return;
  }
  topupWebNanoBtn.disabled = true;
  topupError.textContent = "";
  let handedOffToVerify = false;
  try {
    const sent = await webNano.send({
      to: activeIntent.payTo,
      amountRaw: activeIntent.amountRaw,
      memo: "NanoPlace prepaid paint session",
    });
    if (sent?.hash && isValidBlockHash(sent.hash)) {
      sentTopupProof = sent.hash.toUpperCase();
      topupHashInput.value = sentTopupProof;
      updateTopupButtonsUi();
      handedOffToVerify = true;
      await verifyTopupHash(sentTopupProof);
    }
  } catch (err) {
    topupError.textContent = err instanceof Error ? err.message : "WebNano cancelled";
  } finally {
    if (!handedOffToVerify) {
      topupWebNanoBtn.disabled = false;
    }
  }
});

topupWebWalletBtn.addEventListener("click", () => {
  if (!activeIntent) return;
  if (sentTopupProof) {
    void verifyTopupHash(sentTopupProof);
    return;
  }
  if (topupMessageHandler) {
    window.removeEventListener("message", topupMessageHandler);
    topupMessageHandler = null;
  }
  if (topupPopupTimer !== null) {
    window.clearInterval(topupPopupTimer);
    topupPopupTimer = null;
  }

  const reqId = randomReqId();
  topupReqId = reqId;
  topupError.textContent = "";

  topupMessageHandler = (evt: MessageEvent) => {
    if (evt.origin !== WEB_WALLET_ORIGIN) return;
    if (!topupPopup || evt.source !== topupPopup) return;
    const data = evt.data as
      | { type?: string; reqId?: string; ok?: boolean; hash?: string; error?: string }
      | null;
    if (!data || data.type !== "webnano-pay-result" || data.reqId !== topupReqId) return;

    if (topupMessageHandler) {
      window.removeEventListener("message", topupMessageHandler);
      topupMessageHandler = null;
    }
    if (topupPopupTimer !== null) {
      window.clearInterval(topupPopupTimer);
      topupPopupTimer = null;
    }
    topupPopup = null;
    topupReqId = null;

    if (data.ok === true && typeof data.hash === "string" && isValidBlockHash(data.hash)) {
      sentTopupProof = data.hash.toUpperCase();
      topupHashInput.value = sentTopupProof;
      updateTopupButtonsUi();
      void verifyTopupHash(sentTopupProof);
    } else {
      topupError.textContent = data.error || "WebNano Web payment cancelled";
    }
  };

  window.addEventListener("message", topupMessageHandler);
  const popupUrl = `${WEB_WALLET_URL}/?action=pay&to=${encodeURIComponent(activeIntent.payTo)}&amountRaw=${encodeURIComponent(activeIntent.amountRaw)}&memo=${encodeURIComponent("NanoPlace prepaid paint session")}&reqId=${encodeURIComponent(reqId)}&origin=${encodeURIComponent(window.location.origin)}`;
  const popup = window.open(popupUrl, "webnano_pay", "width=420,height=680");
  if (!popup) {
    window.removeEventListener("message", topupMessageHandler);
    topupMessageHandler = null;
    topupReqId = null;
    topupError.textContent = "Popup blocked — allow popups or use Open in Nano Wallet / QR.";
    return;
  }
  topupPopup = popup;
  topupPopupTimer = window.setInterval(() => {
    let closed = false;
    try {
      closed = !topupPopup || topupPopup.closed;
    } catch {
      closed = true;
    }
    if (closed) {
      if (topupPopupTimer !== null) {
        window.clearInterval(topupPopupTimer);
        topupPopupTimer = null;
      }
      if (topupMessageHandler) {
        window.removeEventListener("message", topupMessageHandler);
        topupMessageHandler = null;
      }
      topupPopup = null;
      topupReqId = null;
    }
  }, 500);
});

topupHashForm.addEventListener("submit", (evt) => {
  evt.preventDefault();
  void verifyTopupHash(topupHashInput.value);
});

// Live WebSocket sync
async function refreshSnapshot(): Promise<void> {
  const res = await fetch("/api/canvas");
  if (!res.ok) throw new Error(`Canvas fetch failed (${res.status})`);
  const buf = new Uint8Array(await res.arrayBuffer());
  applyFullSnapshot(buf);
}

async function refreshStats(): Promise<void> {
  try {
    const res = await fetch("/api/stats");
    if (!res.ok) return;
    const stats = (await res.json()) as { totalPlaced?: number; online?: number };
    if (typeof stats.totalPlaced === "number") totalPlaced = stats.totalPlaced;
    if (typeof stats.online === "number") onlineCount = stats.online;
    updateStatsUi();
  } catch {
    // Ignore transient stats error
  }
}

async function refreshSessionBalance(): Promise<void> {
  if (!sessionState) return;
  const sentToken = sessionState.token;
  try {
    const res = await fetch("/api/sessions/balance", {
      headers: { Authorization: `Bearer ${sentToken}` },
    });
    if (!sessionState || sessionState.token !== sentToken) return;
    if (res.status === 401) {
      const outcome = await renewStoredSession();
      if (outcome !== "renewed") {
        showToast("Your prepaid session has expired.", "err", 6000);
      }
      return;
    }
    if (!res.ok) return;
    const data = (await res.json()) as { balanceRaw?: string };
    if (!sessionState || sessionState.token !== sentToken) return;
    if (typeof data.balanceRaw === "string" && /^\d+$/.test(data.balanceRaw)) {
      sessionState = { token: sentToken, balanceRaw: data.balanceRaw };
      saveStoredSession(sessionState);
      updateSessionUi();
      if (shouldRenewSession(sentToken, Date.now() / 1000)) await renewStoredSession();
    }
  } catch {
    // Ignore
  }
}

function connectWebSocket(): void {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  openLiveSocket(`${proto}//${window.location.host}/api/ws`, {
    onOpen(missedUpdates) {
      liveDot.classList.add("connected");
      if (missedUpdates) refreshSnapshot().catch(() => {});
    },
    onClose() {
      liveDot.classList.remove("connected");
    },
    onMessage(data) {
      try {
        const msg = JSON.parse(data) as {
          type?: string;
          pixels?: PixelInput[];
          totalPlaced?: number;
          online?: number;
        };
        if (typeof msg.totalPlaced === "number") totalPlaced = msg.totalPlaced;
        if (typeof msg.online === "number") onlineCount = msg.online;
        if (msg.type === "pixels" && Array.isArray(msg.pixels)) {
          applyPixelUpdates(msg.pixels);
        }
        updateStatsUi();
      } catch {
        // Ignore malformed frame
      }
    },
  });
}

// Init
async function init(): Promise<void> {
  buildPalette();
  updateSessionUi();
  updatePaidUi();
  updateStatsUi();
  resizeCanvas();
  window.addEventListener("resize", resizeCanvas);

  // Fill initial white buffer before fetch resolves
  pixelIndices.fill(0);
  imageData.data.fill(255);
  offCtx.putImageData(imageData, 0, 0);

  // Default zoom if user didn't pass ?z=
  if (!new URLSearchParams(window.location.search).has("z")) {
    zoom = Math.max(MIN_ZOOM, Math.min(3, Math.min(viewWidth, viewHeight) / 480));
  }
  updateCoordUi();
  scheduleRender();

  // Open WebSocket before snapshot fetch so concurrent paints are never dropped.
  connectWebSocket();

  try {
    await Promise.all([refreshSnapshot(), refreshStats(), refreshSessionBalance()]);
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Failed to load canvas", "err", 5000);
  } finally {
    loadingOverlay.hidden = true;
  }
}

void init();
