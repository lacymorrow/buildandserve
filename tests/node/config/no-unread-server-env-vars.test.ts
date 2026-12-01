import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every key in `serverSchema` is a promise to the person setting Shipkit up:
 * `.env.example` lists it and `bun run doctor` reports on it, so it reads as a
 * supported integration. A key that nothing outside `src/env.ts` and
 * `.env.example` ever mentions is a promise with no code behind it, and the
 * feature report lies by that much. LAC-3818 removed 17 of them: the Alpaca,
 * Alpha Vantage and StockTwits trading keys, the four Twitter posting keys,
 * seven AI provider keys, and Polar's unused platform URL.
 *
 * The check is deliberately loose about what counts as a reader: any mention
 * in any other tracked file passes, including docs and `.github/` workflows.
 * A key read indirectly (`process.env[name]`, a framework injecting it) is
 * still named somewhere, so this does not need an allowlist. Zero mentions
 * anywhere is the only failure.
 *
 * This file excludes itself for the same reason it excludes `.env.example`:
 * a key named in the guard's own prose would count as its own reader and the
 * guard would stop guarding it. Describe keys here, do not spell them.
 */
const REPO_ROOT = process.cwd();
const ENV_FILE = "src/env.ts";
const EXAMPLE_FILE = ".env.example";
const SELF_FILE = "tests/node/config/no-unread-server-env-vars.test.ts";

/** Files that cannot mention an env var in readable text. */
const BINARY_EXTENSIONS = new Set([
  ".avif",
  ".eot",
  ".gif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".lock",
  ".mp3",
  ".mp4",
  ".pdf",
  ".png",
  ".ttf",
  ".webm",
  ".webp",
  ".woff",
  ".woff2",
  ".zip",
]);

function serverSchemaKeys(source: string): string[] {
  const start = source.indexOf("const serverSchema = {");
  const end = source.indexOf("const serverRuntimeEnv =");
  expect(start, `${ENV_FILE} no longer declares 'const serverSchema = {'`).toBeGreaterThan(-1);
  expect(end, `${ENV_FILE} no longer declares 'const serverRuntimeEnv ='`).toBeGreaterThan(start);

  // Top-level entries only: two-space indent, SCREAMING_SNAKE_CASE, then a colon.
  return [...source.slice(start, end).matchAll(/^ {2}([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]);
}

function searchableFiles(): string[] {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);

  // Rename this file without updating SELF_FILE and it starts counting as a
  // reader of every key it names. Fail loudly instead.
  expect(tracked, `SELF_FILE is stale: no tracked file at ${SELF_FILE}`).toContain(SELF_FILE);

  return tracked
    .filter((file) => file !== ENV_FILE && file !== EXAMPLE_FILE && file !== SELF_FILE)
    .filter((file) => !BINARY_EXTENSIONS.has(extname(file).toLowerCase()));
}

describe("server env schema", () => {
  it("declares no key that nothing else in the repo mentions", () => {
    const keys = serverSchemaKeys(readFileSync(join(REPO_ROOT, ENV_FILE), "utf8"));
    expect(keys.length, "parsed no keys out of serverSchema").toBeGreaterThan(20);

    // A whole-name match, so a dead key cannot pass on a longer key's mention:
    // `AUTH_SECRET` is a substring of `BETTER_AUTH_SECRET`. `includes` first,
    // because it is far cheaper than the regex and screens out most files.
    const unmentioned = new Map(
      keys.map((key) => [key, new RegExp(`(?<![A-Z0-9_])${key}(?![A-Z0-9_])`)])
    );

    for (const file of searchableFiles()) {
      if (unmentioned.size === 0) break;
      let text: string;
      try {
        text = readFileSync(join(REPO_ROOT, file), "utf8");
      } catch {
        continue; // Submodule, symlink or a file git tracks but we cannot read.
      }
      for (const [key, wholeName] of unmentioned) {
        if (text.includes(key) && wholeName.test(text)) unmentioned.delete(key);
      }
    }

    expect([...unmentioned.keys()].sort()).toEqual([]);
  });
});
