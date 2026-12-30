// Remembers payments whose pixels are not painted yet. The server accepts the same proof much
// longer than the payment dialog stays open.
import { decodePaymentSignature } from "../nano402/x402";
import { LATE_PROOF_SECONDS, RESUME_SECONDS } from "../palette";

const STORAGE_KEY = "nano_place_paid_proofs_v1";
const MAX_STORED = 5;

export interface PaidProof {
  /** The PAYMENT-SIGNATURE header: block hash and challenge. */
  signature: string;
  challengeId: string;
  /** The request body it was sent with. */
  body: string;
  issuedAt: number;
  /** Unix time from which the server refuses the proof. */
  expiresAt: number;
}

function isPaidProof(value: unknown): value is PaidProof {
  const p = value as PaidProof | null;
  return (
    typeof p === "object" &&
    p !== null &&
    [p.signature, p.challengeId, p.body].every((v) => typeof v === "string") &&
    [p.issuedAt, p.expiresAt].every((v) => typeof v === "number")
  );
}

/** Whether the same proof may still succeed later, and whether the server redeemed it already. */
async function readFailure(res: Response): Promise<{ retry: boolean; redeemed: boolean }> {
  let body: { code?: unknown; transaction?: unknown } = {};
  try {
    body = ((await res.clone().json()) ?? {}) as typeof body;
  } catch {
    // Not from the paint route.
  }
  return {
    retry: res.status >= 500 || res.status === 429 || body.code === "NOT_CONFIRMED",
    redeemed: res.status >= 500 && typeof body.transaction === "string",
  };
}

export class PaidProofs {
  constructor(
    private readonly storage: Pick<Storage, "getItem" | "setItem"> | null,
    private readonly nowSeconds: () => number = () => Math.floor(Date.now() / 1000)
  ) {}

  /** The payment to offer for another try, newest first. */
  next(): PaidProof | null {
    return this.load()[0] ?? null;
  }

  /** Wraps fetch so that each proof is kept until the server painted it or refused it for good. */
  track(fetchFn: typeof fetch): typeof fetch {
    return async (input, init) => {
      const proof = this.read(init);
      if (!proof) return fetchFn(input, init);
      // Saved before sending, so that closing the page meanwhile does not lose it.
      const others = () => this.load().filter((p) => p.signature !== proof.signature);
      const known = this.load().find((p) => p.signature === proof.signature);
      this.save([known ?? proof, ...others()]);
      const res = await fetchFn(input, init);
      if (res.ok) {
        this.save(this.load().filter((p) => p.challengeId !== proof.challengeId));
        return res;
      }
      const { retry, redeemed } = await readFailure(res);
      if (!retry) this.save(others());
      else if (redeemed) this.save([{ ...proof, expiresAt: proof.issuedAt + RESUME_SECONDS }, ...others()]);
      return res;
    };
  }

  private read(init: RequestInit | undefined): PaidProof | null {
    const signature = new Headers(init?.headers).get("PAYMENT-SIGNATURE");
    if (!signature || typeof init?.body !== "string") return null;
    const decoded = decodePaymentSignature(signature);
    if (!decoded.ok) return null;
    const { accepted, payload } = decoded.value;
    const challengeId = payload.challengeId ?? accepted.extra?.challengeId;
    const dialogEnd = accepted.extra?.expiresAt;
    if (typeof challengeId !== "string" || typeof dialogEnd !== "number") return null;
    return {
      signature,
      challengeId,
      body: init.body,
      issuedAt: dialogEnd - accepted.maxTimeoutSeconds,
      expiresAt: dialogEnd + LATE_PROOF_SECONDS,
    };
  }

  private memory: PaidProof[] = [];

  private load(): PaidProof[] {
    let proofs = this.memory;
    try {
      const saved: unknown = JSON.parse(this.storage?.getItem(STORAGE_KEY) ?? "null");
      if (Array.isArray(saved)) proofs = saved.filter(isPaidProof);
    } catch {
      // Storage blocked or damaged: use what this page remembers.
    }
    return proofs.filter((p) => this.nowSeconds() < p.expiresAt);
  }

  private save(proofs: PaidProof[]): void {
    this.memory = proofs.slice(0, MAX_STORED);
    try {
      this.storage?.setItem(STORAGE_KEY, JSON.stringify(this.memory));
    } catch {
      // Storage full or blocked: remembered until the page is closed.
    }
  }
}
