import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `public/r/*.json` are tracked build artifacts that inline the **full text** of every
 * source file their registry item ships. A stale artifact therefore publishes stale code
 * to everyone who runs `shadcn add` against this registry, and the repo looks correct the
 * whole time because only the published copy is behind. `public/r/auth.json` and
 * `public/r/better-auth.json` ship authentication code, so the failure mode is a security
 * fix that lands in source and never reaches a consumer (LAC-4784).
 *
 * `scripts/registry-check.sh` already catches this by running the real generator and
 * diffing, but it needs the network, fetches `shadcn` through `npx` on every run, and
 * takes ~90s. That is too slow for the cheap tier, and a check that only runs in the
 * expensive path is how 11 artifacts drifted on `main` unnoticed (LAC-5137).
 *
 * This is the cheap half, and it needs neither the network nor the generator: the embedded
 * `content` is the source file verbatim, so staleness is a string comparison. Measured at
 * every embedded file across every artifact in ~0.1s (555 files, 41 artifacts as of this commit).
 *
 * It is deliberately a subset of `registry-check.sh`, which still owns everything that
 * needs the generator: item-level schema, `registryDependencies` resolution, and the shape
 * of the generated JSON itself. Keep both.
 */

const ROOT = path.resolve(__dirname, "../../..");
const REGISTRY_DIR = path.join(ROOT, "public/r");

interface RegistryFile {
  path: string;
  content?: string;
}

const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));

const registryItems: { name: string }[] = readJson(path.join(ROOT, "registry.json")).items ?? [];

/** Every built artifact except `registry.json`, which is the index and inlines nothing. */
const artifactNames = readdirSync(REGISTRY_DIR)
  .filter((file) => file.endsWith(".json") && file !== "registry.json")
  .sort();

const filesIn = (artifact: string): RegistryFile[] =>
  readJson(path.join(REGISTRY_DIR, artifact)).files ?? [];

describe("public/r artifacts match the source they inline", () => {
  /**
   * Backstop against a vacuous pass. If `public/r` is empty or `registry.json` stops
   * parsing into items, every `it.each` below silently has nothing to assert and the suite
   * goes green having checked nothing, which is the exact shape of the gap this file
   * closes.
   */
  it("has artifacts and registry items to check", () => {
    expect(registryItems.length).toBeGreaterThan(0);
    expect(artifactNames.length).toBeGreaterThan(0);

    const embeddedCount = artifactNames.reduce(
      (total, artifact) =>
        total + filesIn(artifact).filter((f) => typeof f.content === "string").length,
      0
    );
    expect(
      embeddedCount,
      "no artifact inlines any source, so nothing is being compared"
    ).toBeGreaterThan(0);
  });

  /**
   * A new item in `registry.json` that was never built has no artifact at all, so the
   * per-file comparisons below would never look at it.
   */
  it("builds an artifact for every registry.json item", () => {
    const unbuilt = registryItems
      .map((item) => item.name)
      .filter((name) => !existsSync(path.join(REGISTRY_DIR, `${name}.json`)));

    expect(unbuilt, "run `bun run build:registry` and commit public/r").toEqual([]);
  });

  it.each(artifactNames)("%s inlines source that still exists", (artifact) => {
    const missing = filesIn(artifact)
      .map((file) => file.path)
      .filter((filePath) => !existsSync(path.join(ROOT, filePath)));

    expect(
      missing,
      `public/r/${artifact} ships files that are gone from source. Port the source back, or drop them from registry.json.`
    ).toEqual([]);
  });

  it.each(artifactNames)("%s inlines the current source bytes", (artifact) => {
    const stale = filesIn(artifact)
      .filter((file) => typeof file.content === "string")
      // A source file that is gone is reported by the test above. Skip it here so a
      // deleted file fails with that message instead of an ENOENT from this one.
      .filter((file) => existsSync(path.join(ROOT, file.path)))
      .filter((file) => readFileSync(path.join(ROOT, file.path), "utf8") !== file.content)
      .map((file) => file.path);

    expect(
      stale,
      `public/r/${artifact} is stale against source. Run \`bun run build:registry\` and commit public/r.`
    ).toEqual([]);
  });
});
