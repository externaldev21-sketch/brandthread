import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
describe("public storefront password attempts", () => {
  const source = readFileSync(new URL("../../routes/store.ts", import.meta.url), "utf8");
  it.each(["/site/:slug", "/by-username/:username", "/host-site"])("keeps %s POST attempts behind the authentication limiter", (route) => {
    expect(source).toContain(`router.post("${route}", rateLimit("authentication"),`);
  });
});
