/**
 * isAdmin() opens with an unconditional query against the users table and can
 * follow it with an RBAC lookup, and a single page render asks for admin
 * status three or more times (admin layout, dashboard data, the auth session
 * callback). The fix is React's cache(), which dedupes for the life of one
 * server render.
 *
 * The trap is the key. React keys a cached call on its arguments, and any
 * object argument is keyed by reference through a WeakMap. isAdmin()'s public
 * signature takes `{ email, userId }`, and every callsite writes that literal
 * inline, so a fresh object arrives on every call and the memo never hits.
 * Wrapping the public signature in cache() therefore looks correct, type-
 * checks, passes every behavioural test, and saves nothing.
 *
 * So the cached function has to take flat primitives. That is invisible at the
 * callsites, which is exactly why it can be refactored away by accident. This
 * test reads the source and holds the shape.
 *
 * Why source text and not behaviour: in this test environment `react` resolves
 * to the client build, whose cache() is `(fn) => (...a) => fn(...a)`. There is
 * no render scope and no memo to observe, so no amount of call counting here
 * can tell a working key from a broken one.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SOURCE_PATH = join(process.cwd(), "src", "server", "services", "admin-service.ts");
const source = readFileSync(SOURCE_PATH, "utf8");

/** Parameter list of the one `cache(async (...) => ...)` call in the file. */
const cachedParams = (): string => {
  const match = source.match(/\bcache\(\s*async\s*\(([^)]*)\)/);
  expect(
    match,
    "admin-service.ts no longer wraps an async function in React cache(); isAdmin() is " +
      "back to re-running its users-table query on every call in a render"
  ).not.toBeNull();
  return (match as RegExpMatchArray)[1];
};

describe("isAdmin is memoized per server render", () => {
  it("imports cache from react", () => {
    expect(source).toContain('import { cache } from "react";');
  });

  it("keys the memo on primitives, not on a destructured object", () => {
    const params = cachedParams();

    expect(
      params.includes("{"),
      `the cached function destructures an object (\`${params.trim()}\`). React keys object ` +
        "arguments by reference, and every isAdmin() callsite passes a fresh literal, so this " +
        "memo can never hit. Take positional primitives and unpack in isAdmin() instead"
    ).toBe(false);

    expect(params).toMatch(/\bemail\s*:\s*string\b/);
    expect(params).toMatch(/\buserId\s*\?\s*:\s*string\b/);
  });

  it("calls the memo with both positions filled", () => {
    // React walks one cache node per argument, so `f(email)` and
    // `f(email, undefined)` land on different nodes and miss each other.
    expect(
      source,
      "isAdmin() must forward both positions to the cached function, even when userId is " +
        "undefined, or calls with and without a userId will not share a memo entry"
    ).toMatch(/return\s+\w+\(email,\s*userId\);/);
  });

  it("keeps the object-argument signature on the exported isAdmin", () => {
    // The whole point of the inner function is that no callsite has to change.
    expect(source).toMatch(/export async function isAdmin\(\{\s*email,\s*userId,\s*\}/);
  });
});
