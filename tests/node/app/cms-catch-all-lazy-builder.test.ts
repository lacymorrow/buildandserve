import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The unified CMS catch-all serves every unclaimed URL, and most of those
 * resolve from Payload or 404. Builder.io must therefore stay off the critical
 * path for the common request:
 *
 * 1. No import of the Builder SDK or its React renderer at module scope in
 *    the page, type-only ones included: the page reaches both through
 *    `src/lib/builder-io/` (LAC-3824). The server SDK loads behind a dynamic
 *    import in `builder-sdk.ts`, which the page may import by name because
 *    that module has no static `@builder.io` import of its own, and the
 *    renderer loads through the client module `builder-content.tsx`. A failed
 *    SDK import must also clear the memo, or one transient failure disables
 *    Builder for the life of the server instance.
 * 2. `builder-content.tsx` is a client module. `next/dynamic` called from a
 *    server page leaves the chunk in the route's initial script set, which is
 *    the whole thing these two files exist to avoid.
 * 3. `getPageData` is wrapped in React's `cache()`, because both
 *    `generateMetadata` and the page body need the same document and an
 *    unwrapped lookup queries the CMS twice per request.
 * 4. Both call sites pass identical arguments. `cache()` compares arguments by
 *    identity, so a mismatch silently reinstates the double fetch.
 */
const PAGE = join(process.cwd(), "src", "app", "(app)", "[...slug]", "page.tsx");
const LAZY_RENDERER = join(process.cwd(), "src", "lib", "builder-io", "builder-content.tsx");
const SERVER_SDK = join(process.cwd(), "src", "lib", "builder-io", "builder-sdk.ts");

const page = readFileSync(PAGE, "utf8");
const lazyRenderer = readFileSync(LAZY_RENDERER, "utf8");
const serverSdk = readFileSync(SERVER_SDK, "utf8");

/** Top-level `import ... from "..."` statements, `import type` included. */
const importSources = (source: string) => {
  const found: string[] = [];
  for (const match of source.matchAll(/^import\s+[^;]*?from\s+"([^"]+)";/gm)) {
    if (match[1]) found.push(match[1]);
  }
  return found;
};

/** Top-level imports that survive compilation, so `import type` excluded. */
const runtimeImportSources = (source: string) => {
  const found: string[] = [];
  for (const match of source.matchAll(/^import\s+(?!type\s)[^;]*?from\s+"([^"]+)";/gm)) {
    if (match[1]) found.push(match[1]);
  }
  return found;
};

describe("CMS catch-all keeps Builder.io off the default path", () => {
  it("does not import the Builder SDK or renderer at module scope", () => {
    const eager = importSources(page).filter(
      (specifier) =>
        specifier.startsWith("@builder.io/") || specifier.endsWith("builder-io/builder-io")
    );
    expect(eager).toEqual([]);
  });

  it("loads the server SDK through a dynamic import in the seam module", () => {
    expect(serverSdk).toContain('import("@builder.io/sdk")');
    // A static import here would put the SDK back in the page's module graph,
    // since the page imports this module by name. Type imports are erased, so
    // they are the only kind allowed at module scope.
    const eager = runtimeImportSources(serverSdk).filter((specifier) =>
      specifier.startsWith("@builder.io/")
    );
    expect(eager).toEqual([]);
  });

  it("clears the server SDK memo when the import fails", () => {
    // A rejected promise left in the memo would disable Builder rendering for
    // the life of the server instance, long after the transient cause is gone.
    expect(serverSdk).toMatch(/\.catch\(\(error\) => \{\s*builderSdk = null;/);
  });

  it("reaches the renderer through the client lazy module", () => {
    expect(page).toContain('from "@/lib/builder-io/builder-content"');
    expect(lazyRenderer).toMatch(/^"use client";/m);
    expect(lazyRenderer).toContain('import("./builder-io")');
  });

  it("keeps SSR on for the lazy renderer so Builder content stays crawlable", () => {
    expect(lazyRenderer).not.toMatch(/ssr:\s*false/);
  });

  it("wraps getPageData in cache() and imports cache from react", () => {
    expect(page).toMatch(/const getPageData = cache\(/);
    expect(page).toMatch(/^import\s+\{[^}]*\bcache\b[^}]*\}\s+from\s+"react";/m);
  });

  it("calls getPageData with identical arguments from both call sites", () => {
    const calls = [...page.matchAll(/getPageData\(([^)]*)\)/g)]
      .map((match) => match[1]?.trim())
      .filter((args): args is string => args !== undefined && args.length > 0);

    expect(calls).toHaveLength(2);
    expect(new Set(calls).size).toBe(1);
  });
});
