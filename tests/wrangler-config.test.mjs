import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("names the site, so that challenges do not depend on the host name", () => {
  expect(readFileSync("wrangler.toml", "utf8")).toMatch(/^NANO402_AUDIENCE = "nano-place"$/m);
});
