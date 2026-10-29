/**
 * Better Auth smoke e2e (LAC-4209).
 *
 * Supply-chain bumps of `better-auth` (1.5.x -> 1.7.x under LAC-3816, and the
 * planned Auth.js -> Better Auth default swap under LAC-3801/LAC-3808) were
 * going out with zero coverage of sign-up, sign-in, session persistence, or
 * sign-out. CI green on a bump proved nothing. This spec drives Better Auth
 * end-to-end against its own HTTP endpoints at `/api/better-auth/*`, through
 * the Next route handler, Drizzle adapter, and Postgres testcontainer that
 * the rest of the e2e suite already uses.
 *
 * We hit the API directly rather than the sign-in/sign-up pages because the
 * credentials UI is still wired to Payload CMS + Auth.js; this would hide a
 * broken Better Auth handler behind a working form. The point of this suite
 * is to prove the Better Auth stack itself still works after a version bump.
 *
 * Enablement: Better Auth auto-enables when `APP_SECRET` (or
 * `BETTER_AUTH_SECRET`) is set, which the CI e2e job already sets. The whole
 * suite is skipped when `/api/better-auth/session` returns 404, so a project
 * without Better Auth configured won't false-fail here.
 *
 * OAuth: a full GitHub callback round-trip needs a mock OAuth provider
 * (Better Auth hard-codes github.com for token exchange, so Playwright route
 * mocking from the browser can't intercept the server-side call). Scope for
 * this first pass is the OAuth init smoke: assert the social sign-in
 * endpoint hands back a GitHub authorize URL carrying the configured client
 * id. Full callback coverage is tracked separately.
 */

import { randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  expect,
  request as playwrightRequest,
  test,
} from "@playwright/test";

const BA = "/api/better-auth";

function uniqueEmail(prefix = "ba-smoke"): string {
  return `${prefix}-${randomUUID()}@shipkit.test`;
}

async function isBetterAuthEnabled(request: APIRequestContext): Promise<boolean> {
  const response = await request.get(`${BA}/session`);
  return response.status() !== 404;
}

async function signUpEmail(
  request: APIRequestContext,
  email: string,
  password: string,
  name = "Smoke Tester"
) {
  return request.post(`${BA}/sign-up/email`, {
    data: { email, password, name },
  });
}

async function signInEmail(request: APIRequestContext, email: string, password: string) {
  return request.post(`${BA}/sign-in/email`, {
    data: { email, password },
  });
}

async function getSession(request: APIRequestContext) {
  return request.get(`${BA}/get-session`);
}

async function signOut(request: APIRequestContext) {
  return request.post(`${BA}/sign-out`);
}

test.describe("Better Auth smoke", () => {
  test.beforeEach(async ({ request }) => {
    test.skip(
      !(await isBetterAuthEnabled(request)),
      "Better Auth not configured; set APP_SECRET or BETTER_AUTH_SECRET"
    );
  });

  test("email + password sign-up creates a session", async ({ request }) => {
    const email = uniqueEmail("signup");
    const password = "shipkit-smoke-pw-123!";

    const response = await signUpEmail(request, email, password);
    expect(response.status(), await response.text()).toBe(200);

    const body = await response.json();
    expect(body.user?.email).toBe(email);

    const session = await getSession(request);
    expect(session.status()).toBe(200);
    const sessionBody = await session.json();
    expect(sessionBody?.user?.email).toBe(email);
  });

  test("email + password sign-in on an existing user issues a session cookie", async ({
    request,
    baseURL,
  }) => {
    const email = uniqueEmail("signin");
    const password = "shipkit-smoke-pw-456!";

    const createResponse = await signUpEmail(request, email, password);
    expect(createResponse.status(), await createResponse.text()).toBe(200);

    // Fresh context so we exercise sign-in, not the session the sign-up
    // handler already minted on the current cookie jar.
    const fresh = await playwrightRequest.newContext({ baseURL });
    try {
      const response = await signInEmail(fresh, email, password);
      expect(response.status(), await response.text()).toBe(200);

      const session = await getSession(fresh);
      expect(session.status()).toBe(200);
      const sessionBody = await session.json();
      expect(sessionBody?.user?.email).toBe(email);
    } finally {
      await fresh.dispose();
    }
  });

  test("session survives subsequent requests on the same context", async ({ request }) => {
    const email = uniqueEmail("persist");
    const password = "shipkit-smoke-pw-789!";

    const createResponse = await signUpEmail(request, email, password);
    expect(createResponse.status(), await createResponse.text()).toBe(200);

    const first = await getSession(request);
    expect(first.status()).toBe(200);
    expect((await first.json())?.user?.email).toBe(email);

    const second = await getSession(request);
    expect(second.status()).toBe(200);
    expect((await second.json())?.user?.email).toBe(email);
  });

  test("sign-out clears the session", async ({ request }) => {
    const email = uniqueEmail("signout");
    const password = "shipkit-smoke-pw-abc!";

    const createResponse = await signUpEmail(request, email, password);
    expect(createResponse.status(), await createResponse.text()).toBe(200);

    const before = await getSession(request);
    expect((await before.json())?.user?.email).toBe(email);

    const out = await signOut(request);
    expect(out.status(), await out.text()).toBe(200);

    const after = await getSession(request);
    // Better Auth's /get-session returns the JSON literal `null` for an
    // unauthenticated request (see api/routes/session.mjs). Accept null or
    // an object whose `user` is missing, so the assertion survives shape
    // changes between minor versions.
    const afterJson = await after.json().catch(() => null);
    expect(afterJson === null || afterJson?.user == null).toBe(true);
  });

  test("OAuth social sign-in init hands back a provider authorize URL", async ({ request }) => {
    const githubEnabled =
      process.env.AUTH_GITHUB_ID !== undefined && process.env.AUTH_GITHUB_SECRET !== undefined;
    test.skip(
      !githubEnabled,
      "GitHub OAuth not configured; set AUTH_GITHUB_ID/AUTH_GITHUB_SECRET (mock values are fine for the init smoke)"
    );

    // `maxRedirects: 0` keeps Playwright from following the redirect to
    // github.com, which would be a real external call. Better Auth returns
    // the authorize URL in the response body as well, so we assert on that
    // and tolerate either a JSON `url` field or a `Location` header.
    const response = await request.post(`${BA}/sign-in/social`, {
      data: { provider: "github", callbackURL: "/dashboard" },
      maxRedirects: 0,
    });

    expect([200, 302]).toContain(response.status());

    const location = response.headers().location;
    let authorizeUrl = location;
    if (!authorizeUrl) {
      const body = await response.json().catch(() => null);
      authorizeUrl = body?.url;
    }

    expect(authorizeUrl, "no authorize URL in Location header or response body").toBeTruthy();
    expect(authorizeUrl).toMatch(/github\.com\/login\/oauth\/authorize/);
    const clientId = process.env.AUTH_GITHUB_ID;
    expect(authorizeUrl).toContain(`client_id=${encodeURIComponent(clientId ?? "")}`);
  });
});
