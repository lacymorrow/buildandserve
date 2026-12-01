import { afterEach, describe, expect, it, vi } from "vitest";
import { siteConfig } from "@/config/site-config";
import { addToWaitlist } from "@/server/actions/waitlist-actions";

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  env: { RESEND_API_KEY: "re_test", RESEND_FROM_EMAIL: undefined as string | undefined },
}));

vi.mock("@/env", () => ({ env: mocks.env }));
vi.mock("@/lib/resend", () => ({ resend: { emails: { send: mocks.send } } }));
vi.mock("@/server/feature-guard", () => ({ isFeatureEnabled: () => true }));
vi.mock("@/server/services/waitlist-service", () => ({
  isEmailOnWaitlist: vi.fn(async () => false),
  addWaitlistEntry: vi.fn(async () => ({ id: 1 })),
}));

describe("waitlist welcome email", () => {
  afterEach(() => {
    mocks.env.RESEND_FROM_EMAIL = undefined;
    mocks.send.mockClear();
  });

  // The footer says "Reply to this email and we will take you off the list" (LAC-9211).
  it.each([undefined, "Shipkit <noreply@example.com>"])(
    "sends replies to the support address when RESEND_FROM_EMAIL is %s",
    async (from) => {
      mocks.env.RESEND_FROM_EMAIL = from;

      await addToWaitlist({ email: "ada@example.com", name: "Ada Lovelace" });

      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(mocks.send).toHaveBeenCalledWith(
        expect.objectContaining({ replyTo: siteConfig.email.support })
      );
    }
  );
});
