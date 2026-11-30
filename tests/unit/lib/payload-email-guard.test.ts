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

describe("blockedEmailAdapter", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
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
    vi.stubEnv("ALLOW_REAL_EMAIL_IN_DEV", "");

    expect(payloadEmailIsBlocked()).toBe(false);
  });

  it("blocks in development", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("ALLOW_REAL_EMAIL_IN_DEV", "");

    expect(payloadEmailIsBlocked()).toBe(true);
  });

  it("reads the override, so the escape hatch works for Payload too", () => {
    vi.stubEnv("NODE_ENV", "development");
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
