import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-5095 follow-up. The first round put `assertFeatureEnabled("RESEND")` on
 * `sendFeedback` in resend-actions and called the feedback mail covered. It was
 * not: `submitFeedback` reaches the same mailer through feedback-service, so
 * `DISABLE_RESEND=true` still sent the email. A guard on one action does not
 * cover a second caller of the same service, which is why the check now lives
 * in the service too.
 *
 * Same rule as the sibling refusal suites: refused with no side effect. Every
 * case asserts the outcome *and* that `resend.emails.send` was never reached.
 * `@/server/feature-guard` is never mocked; it evaluates the real feature table
 * against a real `process.env`.
 */

const mocks = vi.hoisted(() => ({
  resendSend: vi.fn(),
}));

vi.mock("@/env", () => ({
  env: new Proxy({} as Record<string, unknown>, {
    get: (_target, prop) => process.env[prop as string],
  }),
}));

vi.mock("@/lib/resend", () => ({
  resend: { emails: { send: mocks.resendSend } },
}));

// No database in this suite. feedback-service tolerates a missing db and still
// returns a result, which keeps the assertions on the email decision alone.
vi.mock("@/server/db", () => ({ db: undefined }));

import { FeatureDisabledError } from "@/server/feature-guard";
import { createFeedback } from "@/server/services/feedback-service";
import { sendFeedbackEmail } from "@/server/services/resend-service";

const BASE_ENV = {
  RESEND_API_KEY: "re_test",
  RESEND_FROM_EMAIL: "noreply@example.test",
};

const input = { content: "the form still sends", source: "dialog" } as const;

describe("DISABLE_RESEND stops the feedback email", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    Object.assign(process.env, BASE_ENV);
    delete process.env.DISABLE_RESEND;
  });

  afterEach(() => {
    process.env = { ...saved };
    vi.clearAllMocks();
  });

  it("sends while the feature is on", async () => {
    mocks.resendSend.mockResolvedValue({ data: { id: "email_1" } });

    const result = await createFeedback({ ...input });

    expect(mocks.resendSend).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: true, requiresEmailFallback: false });
  });

  it("falls back to mailto instead of sending when the feature is off", async () => {
    process.env.DISABLE_RESEND = "true";

    const result = await createFeedback({ ...input });

    expect(mocks.resendSend).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, requiresEmailFallback: true });
    expect(result.mailtoLink).toBeTruthy();
  });

  it("refuses at the mailer itself, so a future caller cannot bypass it", async () => {
    process.env.DISABLE_RESEND = "true";

    await expect(sendFeedbackEmail(input.content)).rejects.toBeInstanceOf(FeatureDisabledError);
    expect(mocks.resendSend).not.toHaveBeenCalled();
  });

  it("still sends through the mailer while the feature is on", async () => {
    mocks.resendSend.mockResolvedValue({ data: { id: "email_2" } });

    await sendFeedbackEmail(input.content);

    expect(mocks.resendSend).toHaveBeenCalledTimes(1);
  });
});
