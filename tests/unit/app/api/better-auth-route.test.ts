import { afterEach, describe, expect, it, vi } from "vitest";

const ROUTE = "@/app/(app)/(authentication)/api/better-auth/[...path]/route";

const loadRoute = async (enabled: boolean, handler = vi.fn(() => new Response("ok"))) => {
  vi.resetModules();
  vi.doMock("@/env", () => ({ env: { NEXT_PUBLIC_FEATURE_BETTER_AUTH_ENABLED: enabled } }));
  vi.doMock("@/server/better-auth/config", () => ({ auth: { handler } }));
  return { route: await import(ROUTE), handler };
};

const loadRouteWithFailingConfig = async () => {
  vi.resetModules();
  vi.doMock("@/env", () => ({ env: { NEXT_PUBLIC_FEATURE_BETTER_AUTH_ENABLED: true } }));
  vi.doMock("@/server/better-auth/config", () => {
    throw new Error("boom: config failed to initialize");
  });
  return { route: await import(ROUTE) };
};

describe("better auth route", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("@/env");
    vi.doUnmock("@/server/better-auth/config");
    vi.restoreAllMocks();
  });

  it("answers 404 on both verbs when the feature is off", async () => {
    const { route, handler } = await loadRoute(false);
    const request = new Request("https://example.test/api/better-auth/session");

    expect((await route.GET(request)).status).toBe(404);
    expect((await route.POST(request)).status).toBe(404);
    // The config module must never be reached while the feature is off: it
    // throws without a database connection.
    expect(handler).not.toHaveBeenCalled();
  });

  it("hands the request to the better auth handler when the feature is on", async () => {
    const { route, handler } = await loadRoute(true);
    const request = new Request("https://example.test/api/better-auth/session");

    expect((await route.GET(request)).status).toBe(200);
    expect((await route.POST(request)).status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenCalledWith(request);
  });

  it("falls back to the 404 gate when the config module throws at import time", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { route } = await loadRouteWithFailingConfig();
    const request = new Request("https://example.test/api/better-auth/ok");

    const getResponse = await route.GET(request);
    const postResponse = await route.POST(request);

    expect(getResponse.status).toBe(404);
    expect(await getResponse.text()).toBe("Better Auth is not configured");
    expect(postResponse.status).toBe(404);
    expect(await postResponse.text()).toBe("Better Auth is not configured");
    // Stack is logged so the misconfig stays visible in platform logs.
    expect(errorSpy).toHaveBeenCalled();
  });
});
