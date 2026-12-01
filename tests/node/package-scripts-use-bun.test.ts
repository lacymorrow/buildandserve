import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Bun is the declared package manager for this repo (see CLAUDE.md). A script that
 * chains `npm run` or calls `npx` contradicts that: it fails outright on a runner
 * that has Bun but not npm, and it resolves tools from a different cache than the
 * one `bun install` populated.
 *
 * The one legitimate exception is a nested project that npm owns. `docs-site/` has
 * its own `package-lock.json`, so `npm --prefix docs-site run <script>` is correct
 * there and stays allowed.
 */

const ALLOWED_NPM_INVOCATIONS = [
  // docs-site/ is npm-managed (it ships its own package-lock.json).
  /^npm --prefix docs-site run [\w:-]+$/,
];

const scripts = JSON.parse(readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"))
  .scripts as Record<string, string>;

const isAllowed = (invocation: string) =>
  ALLOWED_NPM_INVOCATIONS.some((pattern) => pattern.test(invocation.trim()));

/** Split on shell separators so each invocation is judged on its own. */
const invocationsIn = (script: string) => script.split(/&&|\|\||[;&|]/);

describe("package.json scripts use bun, not npm", () => {
  it("has scripts to check", () => {
    expect(Object.keys(scripts).length).toBeGreaterThan(0);
  });

  it.each(Object.entries(scripts))("%s does not shell out to `npm run`", (_name, script) => {
    const offenders = invocationsIn(script).filter(
      (invocation) => /\bnpm run\b/.test(invocation) && !isAllowed(invocation)
    );

    expect(offenders, "use `bun run <script>` instead of `npm run <script>`").toEqual([]);
  });

  it.each(Object.entries(scripts))("%s does not call `npx`", (_name, script) => {
    const offenders = invocationsIn(script).filter((invocation) => /\bnpx\b/.test(invocation));

    expect(offenders, "use `bunx <tool>` instead of `npx <tool>`").toEqual([]);
  });
});
