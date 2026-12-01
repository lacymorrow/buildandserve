import { readFileSync } from "node:fs";
import path from "node:path";
import { resendAdapter } from "@payloadcms/email-resend";
import type { PayloadEmailAdapter, SendEmailOptions } from "payload";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { blockedEmailAdapter, payloadEmailIsBlocked } from "@/lib/payload-email-guard";
import { BLOCKED_RESULT_ID } from "@/lib/resend-guard";

/**
 * Second transport for LAC-9223. `resend-guard.ts` patches the Resend SDK
 * client, which covers `src/server/**`. Payload holds the API key itself and
 * fetches api.resend.com directly, so it bypassed that patch entirely and
 * Payload's mail - admin password resets, verification, form submissions -
 * still left a laptop for real.
 *
 * The negative control at the bottom is the load-bearing part: it proves the
 * real adapter does reach the network with the key, which is the only reason
 * this module exists. If that test ever goes green-by-accident the whole
 * premise is gone.
 */

/** Not a real key; the guarded cases never reach the network with it. */
const FAKE_KEY = "re_test_0000000000000000000000000";

/** Neither adapter touches `payload`, so an empty object is a faithful stand-in. */
const adapterArgs = {} as Parameters<PayloadEmailAdapter>[0];

const message: SendEmailOptions = {
  to: "someone-real@gmail.com",
  subject: "Reset your password",
  html: "<p>here is a link</p>",
};

const fromArgs = {
  defaultFromAddress: "noreply@shipkit.io",
  defaultFromName: "Shipkit",
};

/**
 * Why no test here calls `vi.stubEnv(name, undefined)`, and why the "unset"
 * cases pass `""` instead:
 *
 * `vi.stubEnv` writes through vitest's `import.meta.env` proxy, which has
 * `get` and `set` traps but no `deleteProperty` trap (vitest 4.1,
 * `createImportMetaEnvProxy`). A set reaches `process.env`; a delete lands on
 * the proxy's own stale target and never does. So `stubEnv(name, undefined)`
 * is a silent no-op, and `vi.unstubAllEnvs()` cannot clear a variable that did
 * not exist before the test either. Both leave the previous test's value in
 * `process.env` for the next test to read.
 *
 * That cost two wrong greens in the suite this file replaced: the NODE_ENV
 * "unset" case ran with `development` leaked from the test above it, and the
 * cases after the override test ran with ALLOW_REAL_EMAIL_IN_DEV=true still
 * set, so they asserted blocking while the override was on. LAC-9271.
 *
 * Every env-reading test therefore sets all three variables explicitly, to a
 * real string. `""` is what the predicate sees for an unset var anyway, and it
 * is also how a defined-but-empty Vercel variable arrives. The genuine
 * `undefined` cases are covered where the value is passed in as an argument
 * rather than read from `process.env`.
 */

describe("blockedEmailAdapter", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // Explicit, because an env var left set by an earlier test is not cleared
    // for us. See the note above this describe.
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("ALLOW_REAL_EMAIL_IN_DEV", "");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // Resolves rather than rejects, so an escaping call fails the assertion
    // below instead of failing the test with a network error.
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: "real-resend-id" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("refuses to send and never touches the network", async () => {
    const adapter = blockedEmailAdapter(fromArgs)(adapterArgs);

    const result = await adapter.sendEmail(message);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.id).toBe(BLOCKED_RESULT_ID);
  });

  it("logs the recipient and the payload it refused", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const adapter = blockedEmailAdapter(fromArgs)(adapterArgs);

    await adapter.sendEmail(message);

    const [logged, payload] = warn.mock.calls[0] ?? [];
    expect(String(logged)).toContain("someone-real@gmail.com");
    expect(String(logged)).toContain("ALLOW_REAL_EMAIL_IN_DEV=true");
    expect(JSON.stringify(payload)).toContain("here is a link");
  });

  it("blames VERCEL_ENV on a preview, where NODE_ENV would mislead (LAC-9271)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "preview");
    const adapter = blockedEmailAdapter(fromArgs)(adapterArgs);

    await adapter.sendEmail(message);

    const [logged] = warn.mock.calls[0] ?? [];
    expect(String(logged)).toContain("VERCEL_ENV");
    expect(String(logged)).not.toContain("NODE_ENV");
  });

  it("keeps the from-address Payload was configured with", () => {
    const adapter = blockedEmailAdapter(fromArgs)(adapterArgs);

    expect(adapter.defaultFromAddress).toBe("noreply@shipkit.io");
    expect(adapter.defaultFromName).toBe("Shipkit");
  });

  // Negative control: the adapter the config uses in production does reach the
  // network, with the key in the header. This is the bypass being fixed; if it
  // stops being true, the guard above is guarding nothing.
  it("the real resend adapter sends for real, which is the bypass being closed", async () => {
    const adapter = resendAdapter({ ...fromArgs, apiKey: FAKE_KEY })(adapterArgs);

    await adapter.sendEmail(message);

    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://api.resend.com/emails");
    expect((init as RequestInit | undefined)?.method).toBe("POST");
  });
});

describe("payloadEmailIsBlocked", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("sends in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("ALLOW_REAL_EMAIL_IN_DEV", "");

    expect(payloadEmailIsBlocked()).toBe(false);
  });

  it("blocks in development", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("ALLOW_REAL_EMAIL_IN_DEV", "");

    expect(payloadEmailIsBlocked()).toBe(true);
  });

  it("reads the override, so the escape hatch works for Payload too", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("ALLOW_REAL_EMAIL_IN_DEV", "true");

    expect(payloadEmailIsBlocked()).toBe(false);
  });

  it("blocks on a Vercel preview, where NODE_ENV reads production (LAC-9271)", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("ALLOW_REAL_EMAIL_IN_DEV", "");

    expect(payloadEmailIsBlocked()).toBe(true);
  });

  it("sends on a Vercel production deployment", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("ALLOW_REAL_EMAIL_IN_DEV", "");

    expect(payloadEmailIsBlocked()).toBe(false);
  });

  it("lets the override through on a preview", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("ALLOW_REAL_EMAIL_IN_DEV", "true");

    expect(payloadEmailIsBlocked()).toBe(false);
  });
});

/**
 * The guard is worth nothing if the config stops choosing it. Importing
 * `@/payload.config` in a unit test pulls the whole CMS (and generated types
 * a plain checkout does not have), so assert on the source instead. This
 * catches the wiring being deleted; it does not prove the config evaluates.
 */
describe("payload.config.ts wiring", () => {
  it("picks the blocked adapter over resendAdapter", () => {
    const source = readFileSync(path.join(process.cwd(), "src/payload.config.ts"), "utf8");

    expect(source).toContain("payloadEmailIsBlocked()");
    expect(source).toMatch(/email:\s*payloadEmailIsBlocked\(\)\s*\?\s*blockedEmailAdapter\(/);
  });
});
