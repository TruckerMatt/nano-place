import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("names the site, so that challenges do not depend on the host name", () => {
  expect(readFileSync("wrangler.toml", "utf8")).toMatch(/^NANO402_AUDIENCE = "nano-place"$/m);
});

it("uses a dedicated merchant address separate from nano402", () => {
  const toml = readFileSync("wrangler.toml", "utf8");
  expect(toml).toMatch(
    /^MERCHANT_NANO_ADDRESS = "nano_13smc4krhzbta1ghwn6jaza8utin54rqujx1jnoytosh6iqgzm6ubdarhj5c"$/m
  );
  expect(toml).not.toContain("nano_1b5ggqf3bue5urkm3k6xh9a5iwz6jsqi5d8kd3br5h1gomrmbjofn4a7e11d");
});
