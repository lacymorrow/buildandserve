import { describe, expect, it } from "vitest";

/**
 * `images.remotePatterns` is an allowlist for Next's image optimizer: anything
 * listed can be fetched and re-served from our own origin. It had grown a
 * `**.vercel.app` wildcard (every Vercel deployment on earth), a
 * `shipkit.s3.**.amazonaws.com` wildcard (every bucket in every region), and a
 * row of `{ hostname }` entries with no protocol, which also match plaintext
 * http. Tightened in LAC-3817; this test is what keeps it tight.
 *
 * It asserts on the *exported* config, after every plugin wrapper, because
 * that object is what Next.js reads.
 */
describe("next.config.ts image remotePatterns", () => {
  it("allows no wildcard hostname", async () => {
    const config = (await import("../../next.config")).default;
    const patterns = config.images?.remotePatterns ?? [];

    expect(patterns.length).toBeGreaterThan(0);
    for (const pattern of patterns) {
      const hostname = typeof pattern === "string" ? pattern : pattern.hostname;
      expect(hostname, `wildcard host in remotePatterns: ${hostname}`).not.toContain("*");
    }
  }, 30_000);

  it("pins every entry to https", async () => {
    const config = (await import("../../next.config")).default;
    const patterns = config.images?.remotePatterns ?? [];

    for (const pattern of patterns) {
      const entry = typeof pattern === "string" ? { protocol: undefined } : pattern;
      expect(
        entry.protocol,
        `remotePatterns entry is not https-only: ${JSON.stringify(pattern)}`
      ).toBe("https");
    }
  }, 30_000);
});
