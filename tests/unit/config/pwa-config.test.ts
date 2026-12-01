import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-3631: next-pwa only ever ran as a webpack plugin, so after this project
 * moved to `next build --turbopack` the documented on-by-default PWA feature
 * silently produced no service worker. These cases pin the gate that now
 * decides whether Serwist compiles and registers one.
 */
describe("isPwaEnabled", () => {
  const load = async (env: Record<string, string | undefined>) => {
    vi.resetModules();
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }
    return await import("@/config/pwa-config");
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("is on by default in a production build", async () => {
    const { isPwaEnabled } = await load({ NODE_ENV: "production", DISABLE_PWA: undefined });
    expect(isPwaEnabled()).toBe(true);
  });

  it("is off when DISABLE_PWA is set", async () => {
    const { isPwaEnabled } = await load({ NODE_ENV: "production", DISABLE_PWA: "true" });
    expect(isPwaEnabled()).toBe(false);
  });

  it("is off in development even with the feature enabled", async () => {
    const { isPwaEnabled } = await load({ NODE_ENV: "development", DISABLE_PWA: undefined });
    expect(isPwaEnabled()).toBe(false);
  });

  it("serves the worker from the Serwist route, not the public directory", async () => {
    const { PWA_SW_URL } = await load({});
    expect(PWA_SW_URL).toBe("/serwist/sw.js");
  });
});
