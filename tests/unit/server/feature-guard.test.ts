import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import {
  assertFeatureEnabled,
  FEATURE_DISABLED_MESSAGE,
  FeatureDisabledError,
  isFeatureEnabled,
  withFeature,
} from "@/server/feature-guard";

/**
 * The guard is deliberately not mocked anywhere in this file. It reads the real
 * feature table against a real `process.env`, because the thing under test is
 * exactly the question "does the kill switch reach the server?" and a mocked
 * predicate answers it by assumption.
 */
describe("feature guard", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    process.env.GITHUB_ACCESS_TOKEN = "gho_test";
    process.env.DISABLE_GITHUB_API = undefined;
    delete process.env.DISABLE_GITHUB_API;
  });

  afterEach(() => {
    process.env = { ...saved };
    vi.clearAllMocks();
  });

  describe("isFeatureEnabled", () => {
    it("is on when the table's env condition is satisfied", () => {
      expect(isFeatureEnabled("GITHUB_API")).toBe(true);
    });

    it("is off when the kill switch is set", () => {
      process.env.DISABLE_GITHUB_API = "true";
      expect(isFeatureEnabled("GITHUB_API")).toBe(false);
    });

    it("is off when the required key is missing", () => {
      delete process.env.GITHUB_ACCESS_TOKEN;
      expect(isFeatureEnabled("GITHUB_API")).toBe(false);
    });

    it("is off when a feature it requires is off", () => {
      process.env.RESEND_API_KEY = "re_test";
      process.env.RESEND_FROM_EMAIL = "noreply@example.com";
      expect(isFeatureEnabled("AUTH_RESEND")).toBe(true);

      // AUTH_RESEND requires RESEND, so the broader kill switch takes it down too.
      process.env.DISABLE_RESEND = "true";
      expect(isFeatureEnabled("AUTH_RESEND")).toBe(false);
    });

    it("re-reads the environment on every call, so the kill switch is live", () => {
      expect(isFeatureEnabled("GITHUB_API")).toBe(true);
      process.env.DISABLE_GITHUB_API = "1";
      expect(isFeatureEnabled("GITHUB_API")).toBe(false);
      delete process.env.DISABLE_GITHUB_API;
      expect(isFeatureEnabled("GITHUB_API")).toBe(true);
    });

    it("accepts every truthy spelling the table accepts", () => {
      for (const value of ["true", "1", "yes", "on", "enable", "enabled", "TRUE"]) {
        process.env.DISABLE_GITHUB_API = value;
        expect(isFeatureEnabled("GITHUB_API")).toBe(false);
      }
      process.env.DISABLE_GITHUB_API = "false";
      expect(isFeatureEnabled("GITHUB_API")).toBe(true);
    });
  });

  describe("assertFeatureEnabled", () => {
    it("returns quietly when the feature is on", () => {
      expect(() => assertFeatureEnabled("GITHUB_API")).not.toThrow();
    });

    it("throws FeatureDisabledError when the feature is off", () => {
      process.env.DISABLE_GITHUB_API = "true";
      expect(() => assertFeatureEnabled("GITHUB_API")).toThrow(FeatureDisabledError);
    });

    it("names neither the feature nor the missing key in the message", () => {
      process.env.DISABLE_GITHUB_API = "true";
      try {
        assertFeatureEnabled("GITHUB_API");
        expect.unreachable("should have refused");
      } catch (error) {
        const thrown = error as FeatureDisabledError;
        expect(thrown.message).toBe(FEATURE_DISABLED_MESSAGE);
        expect(thrown.message).not.toContain("GITHUB");
        expect(thrown.message).not.toContain("GITHUB_ACCESS_TOKEN");
        // The key is still available to the server, just not to the caller.
        expect(thrown.feature).toBe("GITHUB_API");
      }
    });

    it("resolves a function selector at call time", () => {
      const selector = vi.fn(() => "GITHUB_API" as const);
      assertFeatureEnabled(selector);
      expect(selector).toHaveBeenCalledTimes(1);
    });
  });

  describe("withFeature", () => {
    it("runs the handler when the feature is on", async () => {
      const handler = vi.fn(async (n: number) => ({ ok: true, n }));
      const action = withFeature("GITHUB_API", () => ({ ok: false }), handler);

      await expect(action(7)).resolves.toEqual({ ok: true, n: 7 });
      expect(handler).toHaveBeenCalledWith(7);
    });

    it("returns the refusal and never reaches the handler when off", async () => {
      process.env.DISABLE_GITHUB_API = "true";
      const handler = vi.fn(async () => ({ ok: true }));
      const action = withFeature(
        "GITHUB_API",
        () => ({ ok: false, error: FEATURE_DISABLED_MESSAGE }),
        handler
      );

      await expect(action()).resolves.toEqual({ ok: false, error: FEATURE_DISABLED_MESSAGE });
      expect(handler).not.toHaveBeenCalled();
    });

    it("gives each refusal its own object", async () => {
      process.env.DISABLE_GITHUB_API = "true";
      const action = withFeature(
        "GITHUB_API",
        () => ({ ok: false }),
        async () => ({ ok: true })
      );

      const [first, second] = await Promise.all([action(), action()]);
      expect(first).not.toBe(second);
    });

    it("picks the feature from the action's own arguments", async () => {
      process.env.STRIPE_SECRET_KEY = "sk_test";
      process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = "pk_test";
      process.env.POLAR_ACCESS_TOKEN = "polar_test";
      process.env.DISABLE_POLAR = "true";

      const handler = vi.fn(async (_input: { provider: "stripe" | "polar" }) => ({ ok: true }));
      const action = withFeature(
        (input: { provider: "stripe" | "polar" }) =>
          input.provider === "stripe" ? "STRIPE" : "POLAR",
        () => ({ ok: false }),
        handler
      );

      await expect(action({ provider: "stripe" })).resolves.toEqual({ ok: true });
      await expect(action({ provider: "polar" })).resolves.toEqual({ ok: false });
      expect(handler).toHaveBeenCalledTimes(1);
    });
  });
});
