/**
 * Regression test for LAC-9198 (fabricated waitlist claims shipped publicly).
 *
 * shipkit.io/waitlist advertised a "50% OFF Early Access / March 2025" offer,
 * a "1,247" signup counter and three invented testimonials, one attributed to a
 * "Senior Developer at Stripe". Shipkit is launched and sells outright, so the
 * offer did not exist and no source was ever found for any of the numbers.
 *
 * The same files ship verbatim inside the `@shipkit/waitlist` registry item, so
 * public/r/waitlist.json was publishing the same text to anyone running
 * `shadcn add`. That is why the artifact is scanned here too: fixing the
 * component without regenerating the artifact leaves the claim live.
 *
 * This guard exists because the first pass at LAC-9198 was verified by grepping
 * a hand-written list of claims rather than the claim itself, and so missed the
 * welcome email in waitlist-actions.ts, which promised every signup a "50%
 * Launch Discount ... locked in forever".
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Specific fabricated or expired claims, not marketing voice. Generic value
 * props ("Ship in Days Not Weeks") are deliberately absent: they make no
 * claim about user data, pricing or dates, so they are not regressions.
 */
const BANNED_CLAIMS: { label: string; pattern: RegExp }[] = [
  { label: "50% discount offer", pattern: /50\s*%\s*(off|launch discount)/i },
  { label: "pricing locked in forever", pattern: /locked in forever/i },
  { label: "expired launch date", pattern: /\b(march 2025|q1 2025)\b/i },
  { label: "invented signup counts", pattern: /1,247|1,200\s*\+|\+47 today/i },
  { label: "invented recommendation rate", pattern: /100\s*%\s*would recommend/i },
  { label: "invented time-saved claim", pattern: /10x faster development/i },
  { label: "unsourced products-shipped claim", pattern: /100\s*\+\s*products/i },
  { label: "invented testimonial attribution", pattern: /senior developer at stripe|alex chen/i },
];

const ROOT = process.cwd();

// A fork that dropped the registry (LAC-8213) has no artifact to scan.
const hasRegistry = existsSync(join(ROOT, "registry.json"));

/**
 * Every surface that can publish waitlist copy: source, action, and artifact.
 * A fork that removed the waitlist page (buildandserve, 6e019784) still ships
 * the action and its welcome email, so a missing path is skipped, not fatal.
 */
const SCANNED_PATHS = [
  "src/app/(app)/waitlist",
  "src/server/actions/waitlist-actions.ts",
  "src/server/services/waitlist-service.ts",
  ...(hasRegistry ? ["public/r/waitlist.json"] : []),
].filter((path) => existsSync(join(ROOT, path)));

const collectFiles = (path: string): string[] => {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap((entry) => collectFiles(join(path, entry)));
};

describe("waitlist copy carries no fabricated claims (LAC-9198)", () => {
  const files = SCANNED_PATHS.flatMap(collectFiles);

  it("scans every waitlist surface, including the registry artifact", () => {
    // Guards the guard: a renamed directory would silently scan nothing.
    expect(files.length).toBeGreaterThan(0);
    expect(files.includes("public/r/waitlist.json")).toBe(hasRegistry);
    expect(files).toContain("src/server/actions/waitlist-actions.ts");
  });

  for (const { label, pattern } of BANNED_CLAIMS) {
    it(`does not publish: ${label}`, () => {
      const hits = files.filter((file) => pattern.test(readFileSync(file, "utf8")));
      expect(hits, `${label} (${pattern}) still present in:\n  ${hits.join("\n  ")}`).toEqual([]);
    });
  }
});
