import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("the copy of nano402", () => {
  const check = (...args) =>
    spawnSync(process.execPath, ["scripts/nano402.mjs", "check", ...args], { encoding: "utf8" });

  it("is unmodified", () => {
    expect(check()).toMatchObject({ status: 0, stderr: "" });
  });

  it("fails the check when a file is edited, added or removed", () => {
    const dir = mkdtempSync(join(tmpdir(), "nano402-copy-"));
    try {
      const reset = () => {
        rmSync(dir, { recursive: true, force: true });
        cpSync("src/nano402", dir, { recursive: true });
      };
      reset();
      expect(check(dir).status).toBe(0);
      appendFileSync(join(dir, "rpc.ts"), "// local change\n");
      expect(check(dir)).toMatchObject({ status: 1, stderr: expect.stringContaining("rpc.ts: edited") });
      reset();
      writeFileSync(join(dir, "extra.ts"), "");
      expect(check(dir)).toMatchObject({ status: 1, stderr: expect.stringContaining("extra.ts: not part") });
      reset();
      rmSync(join(dir, "x402.ts"));
      expect(check(dir)).toMatchObject({ status: 1, stderr: expect.stringContaining("x402.ts: missing") });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
