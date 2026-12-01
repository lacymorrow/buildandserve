import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `signInWithOAuthAction` takes a `providerId` straight from the request and
 * looks up which feature row governs it. Every id the app can hand it needs an
 * entry in that map.
 *
 * LAC-5095 shipped the map with three ids missing and a `?? "AUTH"` fallback
 * for the rest. `AUTH` is on whenever any sign-in method is on, so the guard
 * was a no-op for `resend`, `guest` and `credentials`: `DISABLE_AUTH_RESEND`
 * did not stop an unauthenticated magic-link send and removing
 * `ENABLE_AUTH_GUEST` did not stop a guest session being minted. The fallback
 * is gone now, so an unmapped id is refused rather than waved through, and the
 * refusal is what this test protects. Adding a provider without a map entry
 * breaks its sign-in button; the failure below says so before anyone ships it.
 *
 * This reads source text rather than importing. `auth.ts` is a `"use server"`
 * module, so Next requires every export to be an async function and the map
 * cannot be exported; `auth-providers-utils.ts` filters its list against the
 * env at import time, so importing it would only ever report the ids that
 * happen to be configured here.
 */

const ROOT = join(__dirname, "..", "..", "..");

const readSource = (relativePath: string) =>
  readFileSync(join(ROOT, relativePath), "utf8").replace(/\r\n/g, "\n");

/** The `{ id: "..." }` entries of a named array literal, in source order. */
const extractProviderIds = (source: string, arrayName: string): string[] => {
  const start = source.indexOf(`const ${arrayName} = [`);
  expect(start, `${arrayName} not found; this test is reading the wrong shape`).toBeGreaterThan(-1);

  const end = source.indexOf("\n];", start);
  expect(end, `${arrayName} has no closing bracket`).toBeGreaterThan(start);

  const body = source.slice(start, end);
  return [...body.matchAll(/\bid:\s*"([^"]+)"/g)].map((match) => match[1] as string);
};

/** The keys of a named object literal, in source order. */
const extractMapKeys = (source: string, mapName: string): string[] => {
  const start = source.indexOf(`const ${mapName}: Record<string, FeatureKey> = {`);
  expect(start, `${mapName} not found; this test is reading the wrong shape`).toBeGreaterThan(-1);

  const end = source.indexOf("\n};", start);
  expect(end, `${mapName} has no closing brace`).toBeGreaterThan(start);

  const body = source.slice(start, end);
  return [...body.matchAll(/^\s{2}([a-z][a-zA-Z0-9]*):/gm)].map((match) => match[1] as string);
};

describe("every sign-in provider maps to a feature row", () => {
  const providerIds = extractProviderIds(
    readSource("src/server/auth-js/auth-providers-utils.ts"),
    "allProviderDetails"
  );
  const mappedIds = extractMapKeys(readSource("src/server/actions/auth.ts"), "PROVIDER_FEATURES");

  /*
   * Password login is the one id resolved by a function instead of the map,
   * because its row depends on the active auth strategy: `AUTH_CREDENTIALS`
   * under Auth.js, `BETTER_AUTH` under Better Auth.
   */
  const RESOLVED_ELSEWHERE = ["credentials"];

  it("reads a plausible provider list", () => {
    // Guards against a silent pass if either source is restructured.
    expect(providerIds.length).toBeGreaterThanOrEqual(8);
    expect(providerIds).toContain("github");
    expect(providerIds).toContain("resend");
    expect(providerIds).toContain("guest");
    expect(mappedIds.length).toBeGreaterThanOrEqual(8);
  });

  it.each(
    extractProviderIds(
      readSource("src/server/auth-js/auth-providers-utils.ts"),
      "allProviderDetails"
    )
  )("%s has a feature row", (providerId) => {
    if (RESOLVED_ELSEWHERE.includes(providerId)) {
      expect(readSource("src/server/actions/auth.ts")).toContain(`providerId === "${providerId}"`);
      return;
    }

    expect(mappedIds).toContain(providerId);
  });

  it("maps no id the app cannot produce", () => {
    // A stale entry is harmless but means the map and the provider list have
    // drifted, which is how the missing ones went unnoticed.
    for (const mappedId of mappedIds) {
      expect(providerIds).toContain(mappedId);
    }
  });

  it("has no fallback that resolves an unknown id to a live feature", () => {
    const source = readSource("src/server/actions/auth.ts");
    expect(source).not.toMatch(/PROVIDER_FEATURES\[[^\]]+\]\s*\?\?/);
  });

  /*
   * Security review round 2 on PR #454. Deciding "mapped" by truthiness of the
   * lookup resolved every `Object.prototype` name to an inherited value, so
   * "toString" and friends skipped the refusal branch above and the function
   * ones were handed to a guard that calls a function selector. An own-property
   * check is the fix; this keeps a later edit from quietly dropping it.
   */
  it("decides mapped by own property, not by truthiness of the lookup", () => {
    const source = readSource("src/server/actions/auth.ts");
    expect(source).toMatch(/Object\.hasOwn\(PROVIDER_FEATURES, providerId\)/);
  });
});
