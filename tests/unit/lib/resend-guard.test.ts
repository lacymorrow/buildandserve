import { Resend } from "resend";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyRealEmailGuard, BLOCKED_RESULT_ID, shouldBlockRealEmail } from "@/lib/resend-guard";

/**
 * Regression test for LAC-9223: a local `bun dev` with a live key in `.env`
 * sent real mail from the real shipkit.io domain to whatever address was in
 * the form, and wrote real contacts into the live audience.
 *
 * The network assertions are the point. They are what notices if a future
 * Resend SDK stops routing its writes through `this.resend.post|patch|...`,
 * which is the one assumption the guard rests on.
 */

/** Not a real key; the guarded cases never reach the network with it. */
const FAKE_KEY = "re_test_0000000000000000000000000";

const sendPayload = {
  from: "Shipkit <noreply@shipkit.io>",
  to: ["someone-real@gmail.com"],
  subject: "Welcome to the Shipkit Waitlist!",
  html: "<p>50% off forever</p>",
};

describe("shouldBlockRealEmail", () => {
  it("sends in production", () => {
    expect(shouldBlockRealEmail({ nodeEnv: "production", allowRealEmail: undefined })).toBe(false);
  });

  it.each(["development", "test", undefined])("blocks when NODE_ENV is %s", (nodeEnv) => {
    expect(shouldBlockRealEmail({ nodeEnv, allowRealEmail: undefined })).toBe(true);
  });

  it("allows an explicit opt-in outside production", () => {
    expect(shouldBlockRealEmail({ nodeEnv: "development", allowRealEmail: "true" })).toBe(false);
    expect(shouldBlockRealEmail({ nodeEnv: "development", allowRealEmail: " TRUE " })).toBe(false);
  });

  it.each(["", "false", "1", "yes", "TRUE_ISH"])(
    "keeps blocking for the non-true value %o",
    (allowRealEmail) => {
      expect(shouldBlockRealEmail({ nodeEnv: "development", allowRealEmail })).toBe(true);
    }
  );
});

describe("applyRealEmailGuard", () => {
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

  it("blocks emails.send without touching the network", async () => {
    const client = applyRealEmailGuard(new Resend(FAKE_KEY));

    const result = await client.emails.send(sendPayload);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.error).toBeNull();
    expect(result.data?.id).toBe(BLOCKED_RESULT_ID);
  });

  it("blocks contacts.create, which is how the live audience got polluted", async () => {
    const client = applyRealEmailGuard(new Resend(FAKE_KEY));

    const result = await client.contacts.create({
      email: "someone-real@gmail.com",
      firstName: "Someone",
      audienceId: "00000000-0000-0000-0000-000000000000",
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.error).toBeNull();
    expect(result.data?.id).toBe(BLOCKED_RESULT_ID);
  });

  it("blocks the other write verbs", async () => {
    const client = applyRealEmailGuard(new Resend(FAKE_KEY));

    await client.emails.update({ id: "abc", scheduledAt: "in 1 min" });
    await client.contacts.remove({
      email: "someone-real@gmail.com",
      audienceId: "00000000-0000-0000-0000-000000000000",
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("logs the payload it refused to send", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = applyRealEmailGuard(new Resend(FAKE_KEY));

    await client.emails.send(sendPayload);

    const [message, payload] = warn.mock.calls[0] ?? [];
    expect(String(message)).toContain("ALLOW_REAL_EMAIL_IN_DEV=true");
    expect(JSON.stringify(payload)).toContain("someone-real@gmail.com");
  });

  it("leaves reads alone", async () => {
    const client = applyRealEmailGuard(new Resend(FAKE_KEY));

    await client.emails.get("abc");

    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  // Negative control: without the guard the same call does reach the network,
  // so the assertions above are testing the guard and not a broken client.
  it("an unguarded client still sends", async () => {
    const client = new Resend(FAKE_KEY);

    await client.emails.send(sendPayload);

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("/emails");
  });
});

/**
 * The guard being correct is worth nothing if `@/lib/resend` does not apply it,
 * so assert the wiring on the client every caller actually imports.
 */
describe("the exported resend client", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("refuses to send outside production", async () => {
    vi.stubEnv("RESEND_API_KEY", FAKE_KEY);
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("ALLOW_REAL_EMAIL_IN_DEV", "");
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
      );
    vi.resetModules();

    const { resend } = await import("@/lib/resend");
    if (!resend) {
      throw new Error("expected a client when RESEND_API_KEY is set");
    }
    const result = await resend.emails.send(sendPayload);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.data?.id).toBe(BLOCKED_RESULT_ID);
  });

  it("sends when the override is set", async () => {
    vi.stubEnv("RESEND_API_KEY", FAKE_KEY);
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("ALLOW_REAL_EMAIL_IN_DEV", "true");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: "real-resend-id" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.resetModules();

    const { resend } = await import("@/lib/resend");
    if (!resend) {
      throw new Error("expected a client when RESEND_API_KEY is set");
    }
    await resend.emails.send(sendPayload);

    expect(fetchSpy).toHaveBeenCalledOnce();
  });
});
