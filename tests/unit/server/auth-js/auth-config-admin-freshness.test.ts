import type { Session } from "next-auth";
import type { JWT } from "next-auth/jwt";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  isAdmin: vi.fn(),
}));

vi.mock("@/server/auth-js/auth-providers.config", () => ({ providers: [] }));

vi.mock("@/server/db", () => ({
  db: { query: { users: { findFirst: mocks.findFirst } } },
}));

vi.mock("@/server/services/admin-service", () => ({ isAdmin: mocks.isAdmin }));

vi.mock("@/server/services/github/github-service", () => ({
  grantGitHubAccess: vi.fn(),
  pendingCollaboratorEmail: (username: string) => `github:${username}@pending.local`,
}));

vi.mock("@/server/services/user-service", () => ({
  userService: { ensureUserExists: vi.fn() },
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { authOptions } from "@/server/auth-js/auth.config";

/**
 * Regression coverage for LAC-5096.
 *
 * `callbacks.jwt` only receives `user` at sign-in, so anything computed inside
 * `if (user)` is a snapshot taken then. Admin status used to be computed there
 * and copied into the session verbatim on every resolution, and the session
 * `maxAge` is 30 days: revoking admin left the Admin menu entry in place until
 * the token expired or the user signed in again, and granting admin did not
 * show the entry until the next sign-in.
 */
type Callbacks = NonNullable<typeof authOptions.callbacks>;
type JwtArgs = Parameters<NonNullable<Callbacks["jwt"]>>[0];
type SessionArgs = Parameters<NonNullable<Callbacks["session"]>>[0];

const callbacks: Callbacks = authOptions.callbacks ?? {};

const runJwt = (args: Record<string, unknown>) => {
  if (!callbacks.jwt) throw new Error("no jwt callback configured");
  return callbacks.jwt(args as unknown as JwtArgs);
};

const runSession = (session: unknown, token: unknown, user?: unknown) => {
  if (!callbacks.session) throw new Error("no session callback configured");
  return callbacks.session({ session, token, user } as unknown as SessionArgs);
};

const sessionShell = (overrides: Record<string, unknown> = {}) =>
  ({
    user: { id: "user-1", email: "owner@example.com", ...overrides },
    expires: new Date(Date.now() + 60_000).toISOString(),
  }) as unknown as Session;

describe("session admin status is current, not the sign-in snapshot (LAC-5096)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.findFirst.mockResolvedValue({ githubUsername: null, accounts: [] });
  });

  it("reports false for a token minted while admin once the grant is gone", async () => {
    // The revoke direction: this is the bug. Token says admin, the service
    // (the single source of truth, re-read per request by every real gate)
    // says no.
    mocks.isAdmin.mockResolvedValue(false);

    const result = await runSession(sessionShell(), {
      id: "user-1",
      email: "owner@example.com",
      isAdmin: true,
    });

    expect(result.user.isAdmin).toBe(false);
    expect(mocks.isAdmin).toHaveBeenCalledWith({
      email: "owner@example.com",
      userId: "user-1",
    });
  });

  it("reports true on the first request after a grant, with no re-login", async () => {
    // The grant direction: a token minted before `role = 'admin'` was set
    // carries no claim at all, and the Admin entry used to stay hidden until
    // the session expired.
    mocks.isAdmin.mockResolvedValue(true);

    const result = await runSession(sessionShell(), {
      id: "user-1",
      email: "owner@example.com",
    });

    expect(result.user.isAdmin).toBe(true);
  });

  it("does not let a forged token claim stand in for a lookup", async () => {
    // `token.isAdmin` is no longer read, so even a token that somehow carried
    // the claim gets the service's answer.
    mocks.isAdmin.mockResolvedValue(false);

    const result = await runSession(sessionShell(), {
      id: "user-1",
      email: "owner@example.com",
      isAdmin: true,
      role: "admin",
    });

    expect(result.user.isAdmin).toBe(false);
  });

  it("answers false when the lookup throws, rather than failing the session", async () => {
    // Fail closed: hide an entry the user may be entitled to rather than
    // break every session read, and never show one on an error.
    mocks.isAdmin.mockRejectedValue(new Error("database unreachable"));

    const result = await runSession(sessionShell(), {
      id: "user-1",
      email: "owner@example.com",
      isAdmin: true,
    });

    expect(result.user.isAdmin).toBe(false);
    expect(result.user.id).toBe("user-1");
  });

  it("does not look up admin status for a guest session", async () => {
    // The guest guard does the work here, not the email guard: the guest
    // provider does mint a token with an address on it.
    const result = await runSession(sessionShell(), {
      id: "guest-1",
      email: "guest-1@guest.local",
      isGuest: true,
    });

    expect(mocks.isAdmin).not.toHaveBeenCalled();
    expect(result.user.isAdmin).toBe(false);
  });

  it("does not look up admin status when there is no email to look up", async () => {
    // A token with no `email` maps to `session.user.email === ""`, and
    // `isAdmin("")` can only ever be a wasted round trip.
    const result = await runSession(sessionShell({ email: "" }), { id: "user-1" });

    expect(mocks.isAdmin).not.toHaveBeenCalled();
    expect(result.user.isAdmin).toBe(false);
  });

  it("still resolves admin status under the database session strategy", async () => {
    // No token: Auth.js passes `user` instead. That branch already recomputed,
    // and the shared block has to keep doing it.
    mocks.isAdmin.mockResolvedValue(true);

    const result = await runSession(sessionShell(), undefined, {
      id: "db-user-1",
      email: "dbuser@example.com",
    });

    expect(result.user.isAdmin).toBe(true);
    expect(mocks.isAdmin).toHaveBeenCalledWith({
      email: "dbuser@example.com",
      userId: "db-user-1",
    });
  });

  it("does not spend an admin lookup at sign-in, since nothing reads the claim", async () => {
    // The jwt callback used to call `isAdmin()` on every sign-in to populate a
    // claim that is now recomputed per request. Keeping that call would pay
    // for an answer nobody reads.
    const token = await runJwt({
      token: {} as unknown as JWT,
      user: { id: "user-1", email: "owner@example.com", name: "Owner" },
      account: { provider: "github" },
    });

    expect(mocks.isAdmin).not.toHaveBeenCalled();
    expect(token?.isAdmin).toBeUndefined();
    // The rest of the sign-in mapping still happens.
    expect(token?.id).toBe("user-1");
    expect(token?.email).toBe("owner@example.com");
  });
});
