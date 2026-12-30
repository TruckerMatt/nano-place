export const CANVAS_WIDTH = 1000;
export const CANVAS_HEIGHT = 1000;
export const TOTAL_PIXELS = CANVAS_WIDTH * CANVAS_HEIGHT;
export const CHUNK_SIZE = 100;
export const CHUNKS_PER_ROW = CANVAS_WIDTH / CHUNK_SIZE;
export const CHUNK_BYTES = CHUNK_SIZE * CHUNK_SIZE;
export const MAX_BATCH_PIXELS = 25;
/** A payment made in time can be handed in for this long after its invoice expired. */
export const LATE_PROOF_SECONDS = 3600;
/**
 * A redeemed payment whose pixels were not painted can be used again for this long after its
 * invoice was issued. The ledger remembers each redeemed block for at least as long.
 */
export const RESUME_SECONDS = 7 * 86_400;
export const PIXEL_PRICE_XNO = "0.0001";
export const PIXEL_PRICE_UNITS = 1n; // 1 unit = 0.0001 XNO (10^26 raw)
export const PIXEL_PRICE_RAW = 100_000_000_000_000_000_000_000_000n; // 0.0001 XNO

export interface PaletteColor {
  readonly index: number;
  readonly name: string;
  readonly hex: string;
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

const RAW_PALETTE: ReadonlyArray<readonly [string, string]> = [
  ["White", "#FFFFFF"],
  ["Light Gray", "#D4D7D9"],
  ["Gray", "#898D90"],
  ["Dark Gray", "#515252"],
  ["Black", "#000000"],
  ["Burgundy", "#6D001A"],
  ["Dark Red", "#BE0039"],
  ["Red", "#FF4500"],
  ["Coral", "#FF99AA"],
  ["Orange", "#FFA800"],
  ["Yellow", "#FFD635"],
  ["Pale Yellow", "#FFF8B8"],
  ["Dark Green", "#00A368"],
  ["Green", "#00CC78"],
  ["Light Green", "#7EED56"],
  ["Dark Teal", "#00756F"],
  ["Teal", "#009EAA"],
  ["Light Teal", "#00CCC0"],
  ["Dark Blue", "#2450A4"],
  ["Blue", "#3690EA"],
  ["Nano Blue", "#209CE9"],
  ["Light Blue", "#51E9F4"],
  ["Indigo", "#493AC1"],
  ["Periwinkle", "#6A5CFF"],
  ["Lavender", "#94B3FF"],
  ["Dark Purple", "#811E9F"],
  ["Purple", "#B44AC0"],
  ["Pale Purple", "#E4ABFF"],
  ["Magenta", "#DE107F"],
  ["Pink", "#FF3881"],
  ["Dark Brown", "#6D482F"],
  ["Brown", "#9C6926"],
];

function parseHexColor(hex: string): { r: number; g: number; b: number } {
  const clean = hex.slice(1);
  return {
    r: Number.parseInt(clean.slice(0, 2), 16),
    g: Number.parseInt(clean.slice(2, 4), 16),
    b: Number.parseInt(clean.slice(4, 6), 16),
  };
}

export const PALETTE: ReadonlyArray<PaletteColor> = RAW_PALETTE.map(
  ([name, hex], index) => {
    const { r, g, b } = parseHexColor(hex);
    return { index, name, hex, r, g, b };
  }
);

export const PALETTE_COUNT = PALETTE.length;

export interface PixelInput {
  x: number;
  y: number;
  c: number;
}

export type ValidatePixelBatchResult =
  | { ok: true; pixels: PixelInput[] }
  | { ok: false; error: string };

function isIntegerInRange(val: unknown, min: number, maxExclusive: number): val is number {
  return (
    typeof val === "number" &&
    Number.isInteger(val) &&
    val >= min &&
    val < maxExclusive
  );
}

function parseSinglePixel(entry: unknown, label: string): { ok: true; pixel: PixelInput } | { ok: false; error: string } {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { ok: false, error: `${label} must be an object with integer x, y, c fields` };
  }
  const obj = entry as { x?: unknown; y?: unknown; c?: unknown };
  if (!isIntegerInRange(obj.x, 0, CANVAS_WIDTH)) {
    return { ok: false, error: `${label}.x must be an integer between 0 and ${CANVAS_WIDTH - 1}` };
  }
  if (!isIntegerInRange(obj.y, 0, CANVAS_HEIGHT)) {
    return { ok: false, error: `${label}.y must be an integer between 0 and ${CANVAS_HEIGHT - 1}` };
  }
  if (!isIntegerInRange(obj.c, 0, PALETTE_COUNT)) {
    return { ok: false, error: `${label}.c must be an integer between 0 and ${PALETTE_COUNT - 1}` };
  }
  return { ok: true, pixel: { x: obj.x, y: obj.y, c: obj.c } };
}

/**
 * Validates either `{ x, y, c }` or `{ pixels: [{ x, y, c }, ...] }`.
 * Enforces `1..MAX_BATCH_PIXELS` BEFORE deduplication so callers cannot abuse oversized payloads.
 * Deduplicates by `(x, y)` keeping the last color entry.
 */
export function validatePixelBatch(body: unknown): ValidatePixelBatchResult {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }

  const record = body as { pixels?: unknown; x?: unknown; y?: unknown; c?: unknown };
  let rawItems: unknown[];

  if (record.pixels !== undefined) {
    if (!Array.isArray(record.pixels)) {
      return { ok: false, error: "pixels must be an array" };
    }
    if (record.pixels.length < 1) {
      return { ok: false, error: "pixels must contain at least 1 pixel" };
    }
    if (record.pixels.length > MAX_BATCH_PIXELS) {
      return {
        ok: false,
        error: `pixels cannot contain more than ${MAX_BATCH_PIXELS} items per request`,
      };
    }
    rawItems = record.pixels;
  } else {
    rawItems = [record];
  }

  const deduped = new Map<number, PixelInput>();
  for (let i = 0; i < rawItems.length; i++) {
    const label = record.pixels !== undefined ? `pixels[${i}]` : "pixel";
    const parsed = parseSinglePixel(rawItems[i], label);
    if (!parsed.ok) return parsed;
    const key = parsed.pixel.y * CANVAS_WIDTH + parsed.pixel.x;
    if (deduped.has(key)) {
      deduped.delete(key);
    }
    deduped.set(key, parsed.pixel);
  }

  return { ok: true, pixels: Array.from(deduped.values()) };
}

/** Exact integer-arithmetic XNO price string for `count` pixels (0.0001 XNO each). */
export function priceXnoForPixelCount(count: number): string {
  if (!Number.isInteger(count) || count < 1 || count > MAX_BATCH_PIXELS) {
    throw new Error(`Invalid pixel batch count: ${count}`);
  }
  const tenThousandths = BigInt(count) * PIXEL_PRICE_UNITS;
  const whole = tenThousandths / 10_000n;
  const frac = (tenThousandths % 10_000n).toString().padStart(4, "0");
  return `${whole}.${frac}`;
}

export function isValidPixelCoordParam(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d{1,3}$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n >= CANVAS_WIDTH) return null;
  return n;
}
