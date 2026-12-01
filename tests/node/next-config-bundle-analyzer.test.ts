import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * `@next/bundle-analyzer` sat in package.json for months with nothing calling
 * it, so all four `analyze*` scripts were silent no-ops and the 393 client
 * components had no size visibility at all (LAC-3817). The wiring is easy to
 * lose again: it is one call at the bottom of next.config.ts, and when it is
 * missing the scripts still exit 0 and still print a build summary.
 *
 * These tests assert on the *exported* config, after every plugin wrapper,
 * because that object is what Next.js reads. They drive the webpack hook with a
 * stub rather than running a build: a real webpack build of this repo needs
 * more than 4 GB of heap and 20+ minutes, which is not a unit test.
 */

/** Minimal shape the webpack hook chain touches. */
const webpackConfigStub = () => ({
  plugins: [] as unknown[],
  module: { rules: [] as unknown[] },
  resolve: { alias: {} as Record<string, unknown> },
});

/** The second argument Next.js passes a webpack hook. */
const webpackOptionsStub = (nextRuntime?: "nodejs" | "edge") =>
  ({
    nextRuntime,
    dev: false,
    isServer: Boolean(nextRuntime),
    defaultLoaders: { babel: {} },
  }) as never;

const pluginNames = (plugins: unknown[]) =>
  plugins.map((plugin) => (plugin as { constructor?: { name?: string } })?.constructor?.name);

/** Re-import next.config.ts under the given env, bypassing the module cache. */
const loadConfig = async (env: Record<string, string | undefined>) => {
  const previous = { ANALYZE: process.env.ANALYZE, BUNDLE_ANALYZE: process.env.BUNDLE_ANALYZE };

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  vi.resetModules();
  try {
    return (await import("../../next.config")).default;
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

// Importing next.config.ts cold takes several seconds.
const TIMEOUT_MS = 30_000;

afterEach(() => {
  vi.resetModules();
});

describe("next.config.ts bundle analyzer", () => {
  it(
    "adds the analyzer plugin when ANALYZE is set",
    async () => {
      const config = await loadConfig({ ANALYZE: "true", BUNDLE_ANALYZE: undefined });
      const webpackConfig = webpackConfigStub();

      expect(typeof config.webpack).toBe("function");
      config.webpack?.(webpackConfig, webpackOptionsStub());

      expect(pluginNames(webpackConfig.plugins)).toContain("BundleAnalyzerPlugin");
    },
    TIMEOUT_MS
  );

  it(
    "adds the analyzer plugin when BUNDLE_ANALYZE names a target",
    async () => {
      const config = await loadConfig({ ANALYZE: undefined, BUNDLE_ANALYZE: "browser" });
      const webpackConfig = webpackConfigStub();

      config.webpack?.(webpackConfig, webpackOptionsStub());

      expect(pluginNames(webpackConfig.plugins)).toContain("BundleAnalyzerPlugin");
    },
    TIMEOUT_MS
  );

  it(
    "adds nothing to a normal build",
    async () => {
      const config = await loadConfig({ ANALYZE: undefined, BUNDLE_ANALYZE: undefined });
      const webpackConfig = webpackConfigStub();

      config.webpack?.(webpackConfig, webpackOptionsStub());

      expect(pluginNames(webpackConfig.plugins)).not.toContain("BundleAnalyzerPlugin");
    },
    TIMEOUT_MS
  );

  it(
    "keeps the fumadocs loader scoping that the wrapper delegates to",
    async () => {
      // The analyzer replaces config.webpack and calls the previous hook itself.
      // If that delegation breaks, app-level .mdx routes fail to compile, so
      // pin it: the fumadocs rule must still be scoped with the analyzer on.
      const config = await loadConfig({ ANALYZE: "true", BUNDLE_ANALYZE: undefined });
      const webpackConfig = webpackConfigStub();

      config.webpack?.(webpackConfig, webpackOptionsStub());

      const fumadocsRules = webpackConfig.module.rules.filter((entry) =>
        JSON.stringify(entry).includes("fumadocs-mdx/webpack/mdx")
      );
      expect(fumadocsRules.length).toBeGreaterThan(0);
      for (const rule of fumadocsRules) {
        expect((rule as { include?: unknown }).include).toBeDefined();
      }
    },
    TIMEOUT_MS
  );
});
