import { bytesToHex, computeStateBlockHash, nanoAddressToPublicKey } from "../src/nano402/blake2b";
import type { MockNanoRpcClient, NanoSignedStateBlock } from "../src/nano402/rpc";

export const MERCHANT =
  "nano_1b5ggqf3bue5urkm3k6xh9a5iwz6jsqi5d8kd3br5h1gomrmbjofn4a7e11d";
export const OTHER_ADDR =
  "nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3";
export const PAYER = OTHER_ADDR;

let seeded = 0;

/**
 * Seeds a confirmed send to the merchant and the payer's block before it. Both blocks have
 * their real hashes, so the amount can be proven from the balances. Returns the send's hash.
 */
export function seedConfirmedBlock(
  rpc: MockNanoRpcClient,
  amountRaw: string,
  nowSec: number
): string {
  const before = 10n ** 33n;
  const make = (previous: string, balance: bigint, link: string): NanoSignedStateBlock => ({
    type: "state",
    account: PAYER,
    previous,
    representative: MERCHANT,
    balance: balance.toString(),
    link,
    link_as_account: MERCHANT,
    signature: "0".repeat(128),
    work: "0".repeat(16),
  });
  seeded++;
  const opened = make(seeded.toString(16).padStart(64, "0"), before, "A".repeat(64));
  const openedHash = computeStateBlockHash(opened)!;
  const send = make(
    openedHash,
    before - BigInt(amountRaw),
    bytesToHex(nanoAddressToPublicKey(MERCHANT)!)
  );
  const hash = computeStateBlockHash(send)!;
  const record = { block_account: PAYER, local_timestamp: String(nowSec), confirmed: true };
  rpc.seedBlock(openedHash, { ...record, amount: before.toString(), height: "1", subtype: "receive", block: opened });
  rpc.seedBlock(hash, { ...record, amount: amountRaw, height: "2", subtype: "send", block: send });
  return hash;
}
