import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Builder.io is an optional integration, so it has to live behind one seam:
 * the directory `src/lib/builder-io/` plus the single Next config entry
 * `src/config/nextjs/with-builder.ts`. Anything that reaches for
 * `@builder.io/*` from outside those two places spreads the dependency back
 * into core and makes the integration un-liftable (LAC-3824).
 *
 * Type-only imports count too. `import type { X } from "@builder.io/sdk"` is
 * erased at runtime, but it still fails `tsc` once the package is gone, so
 * core files re-export Builder types through the directory instead.
 */
const SRC = join(process.cwd(), "src");

/** The seam: the directory, and the one config entry that wraps next.config. */
const SEAM = ["lib/builder-io", "config/nextjs/with-builder.ts"];

const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".css"];

const relPath = (file: string) => relative(SRC, file).split("\\").join("/");

const isInsideSeam = (file: string) => {
  const rel = relPath(file);
  return SEAM.some((entry) => rel === entry || rel.startsWith(`${entry}/`));
};

const collect = (dir: string, found: string[] = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collect(full, found);
    } else if (EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
      found.push(full);
    }
  }
  return found;
};

/** Every source file in src/ that is not part of the Builder.io seam. */
const coreFiles = collect(SRC).filter((file) => !isInsideSeam(file));

const offendersContaining = (needles: string[]) =>
  coreFiles
    .filter((file) => {
      const source = readFileSync(file, "utf8");
      return needles.some((needle) => source.includes(needle));
    })
    .map(relPath)
    .sort();

describe("Builder.io stays behind one seam", () => {
  it("finds core files to check", () => {
    // Guards the walk itself: an empty list would make every assertion below
    // pass for the wrong reason.
    expect(coreFiles.length).toBeGreaterThan(100);
  });

  it("has no @builder.io reference outside src/lib/builder-io/ and the config entry", () => {
    expect(offendersContaining(["@builder.io/"])).toEqual([]);
  });

  it("keeps every Builder.io asset inside the directory", () => {
    // Before LAC-3824 the integration was spread across src/builder-registry.ts,
    // src/components/modules/builder/ and src/styles/builder-io.css. Nothing in
    // core should name those paths again.
    expect(
      offendersContaining(["@/builder-registry", "components/modules/builder", "styles/builder-io"])
    ).toEqual([]);
  });
});
