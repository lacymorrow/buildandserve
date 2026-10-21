import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The docs article has to be in the served HTML in document order, not behind a
 * Suspense boundary.
 *
 * React streams a suspended subtree into a `<div hidden id="S:n">` near the end
 * of the response and swaps it into place with a `$RC(...)` script. The visible
 * slot holds the fallback. A browser never notices. A crawler that does not run
 * JS reads the fallback as the page body.
 *
 * Measured on https://shipkit.io/docs/development while a `loading.tsx` sat in
 * the `[[...slug]]` segment (LAC-3525):
 *
 *     all text in the response : 581 words
 *     hidden S:0 block         : 386 words   <- the entire article
 *     visible in document order: 199 words   <- nav chrome only
 *
 * 199 is under the 200-word floor Ahrefs uses for "low word count", which is
 * how this surfaced as an SEO finding across ~25 URLs.
 *
 * Nothing here defers meaningfully anyway: `getDocFromParams` reads an
 * in-memory fumadocs page map and the MDX body is compiled at build time, so a
 * fallback covers work that is already done.
 *
 * Sibling rule: tests/node/app/no-loading-above-not-found.test.ts, which guards
 * the status code rather than the body. It permits a same-folder `loading.*`
 * when a sibling layout settles the 404 first. That permission is exactly the
 * shape this test refuses for docs.
 */
const DOCS_DIR = join(process.cwd(), "src", "app", "(app)", "docs");
const PAGE_FILE = join(DOCS_DIR, "[[...slug]]", "page.tsx");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

describe("docs content renders in document order", () => {
  it("has no loading file anywhere under the docs segment", () => {
    const offenders = walk(DOCS_DIR)
      .filter((f) => /\/loading\.(tsx?|jsx?)$/.test(f))
      .map((f) => relative(DOCS_DIR, f));

    expect(offenders).toEqual([]);
  });

  it("does not wrap the MDX body in a Suspense boundary", () => {
    expect(readFileSync(PAGE_FILE, "utf8")).not.toMatch(/<Suspense\b/);
  });
});
