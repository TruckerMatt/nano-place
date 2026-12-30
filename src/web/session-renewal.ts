// Keeps a prepaid session usable: its balance never expires, but its token does.
import { decodeSessionTokenUnsafe } from "../nano402/session";

export type RenewResult =
  | { status: "renewed"; token: string; balanceRaw: string }
  /** The server says that this token can no longer be used. */
  | { status: "rejected" }
  /** No answer, or a server without renewal: keep the token and try again later. */
  | { status: "unavailable" };

/** Unix time at which the token stops working, or null when it cannot be read. */
export function sessionExpiry(token: string): number | null {
  const exp = decodeSessionTokenUnsafe(token)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) ? exp : null;
}

/** True once half of the token's lifetime is over, so that a regular visitor never loses it. */
export function shouldRenewSession(token: string, nowSeconds: number): boolean {
  const payload = decodeSessionTokenUnsafe(token);
  if (typeof payload?.exp !== "number" || typeof payload.iat !== "number") return false;
  return nowSeconds >= payload.iat + (payload.exp - payload.iat) / 2;
}

export async function renewSession(token: string, fetchFn: typeof fetch): Promise<RenewResult> {
  try {
    const res = await fetchFn("/api/sessions/renew", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) return { status: "rejected" };
    if (!res.ok) return { status: "unavailable" };
    const data = (await res.json()) as { token?: unknown; balanceRaw?: unknown };
    if (
      typeof data.token !== "string" ||
      data.token.length === 0 ||
      typeof data.balanceRaw !== "string" ||
      !/^\d+$/.test(data.balanceRaw)
    ) {
      return { status: "unavailable" };
    }
    return { status: "renewed", token: data.token, balanceRaw: data.balanceRaw };
  } catch {
    return { status: "unavailable" };
  }
}
