import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Drift guard for LAC-3909.
 *
 * Vercel used to run its own `build:vercel` script. It skipped
 * `sync-docs-images` and `fumadocs-mdx`, so on Vercel the fumadocs generator
 * only ran at install time. The skew was invisible until a fumadocs bump
 * changed what the generator emits, which killed three cold builds one second
 * into "Creating an optimized production build" while the same tree built
 * fine locally.
 *
 * The fix is one build script for every environment. These tests fail if a
 * second build path reappears.
 */

const ROOT = path.resolve(__dirname, "../../..");

const readJson = (file: string): Record<string, any> =>
  JSON.parse(readFileSync(path.join(ROOT, file), "utf8"));

const packageJson = readJson("package.json");
const vercelJson = readJson("vercel.json");
const scripts: Record<string, string> = packageJson.scripts ?? {};

/**
 * The script runner this repo installs with. Shipkit runs bun; a fork that
 * installs with pnpm (buildandserve) cannot call bun from postinstall, because
 * its CI runners have no bun. The single-build-path rule is the same either way.
 */
const RUN = String(packageJson.packageManager ?? "").startsWith("pnpm") ? "pnpm run" : "bun run";

/** Every step that has to run before `next build` sees the tree. */
const GENERATION_STEPS = [
  "scripts/generate-providers.ts",
  "scripts/prebuild-content.mjs",
  "scripts/sync-docs-images.mjs",
  "fumadocs-mdx",
];

describe("build scripts", () => {
  it("has Vercel run the same build script as a developer", () => {
    expect(vercelJson.buildCommand).toBe(`${RUN} build`);
  });

  it("defines exactly one build script", () => {
    const buildScripts = Object.keys(scripts).filter(
      (name) => name === "build" || name.startsWith("build:")
    );
    // build:registry and build:storybook build other artifacts, not the app.
    const appBuilds = buildScripts.filter(
      (name) => !["build:registry", "build:storybook"].includes(name)
    );
    expect(appBuilds).toEqual(["build"]);
  });

  it("runs generation before next build", () => {
    expect(scripts.build).toContain(`${RUN} generate`);
    const generateIndex = scripts.build.indexOf(`${RUN} generate`);
    const nextBuildIndex = scripts.build.indexOf("next build");
    expect(generateIndex).toBeGreaterThanOrEqual(0);
    expect(nextBuildIndex).toBeGreaterThan(generateIndex);
  });

  it("keeps every generation step in the generate script", () => {
    for (const step of GENERATION_STEPS) {
      expect(scripts.generate).toContain(step);
    }
  });

  it("keeps the heap cap in the build script, not in a Vercel env var", () => {
    // A NODE_OPTIONS project env var on Vercel also applies to every
    // serverless function at runtime. Keep the cap scoped to the build.
    expect(scripts.build).toMatch(/NODE_OPTIONS='--max-old-space-size=\d+'/);
  });

  it("does not define a prebuild hook that would double-run generation", () => {
    expect(scripts.prebuild).toBeUndefined();
  });

  it("generates the same content at install time", () => {
    expect(scripts.postinstall).toContain(`${RUN} generate`);
  });
});
