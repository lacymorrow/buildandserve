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
 * Regression coverage for LAC-5034.
 *
 * `callbacks.jwt` receives the body of a client `POST /api/auth/session` as its
 * `session` argument, and `callbacks.session` returns what the same client then
 * reads back from `GET /api/auth/session`. Copying `githubUsername` or
 * `accounts` out of that body let any authenticated user forge a linked GitHub
 * account and an arbitrary username, which `connectGitHub()` then invited as a
 * collaborator on the private repository.
 */
const forgedUpdatePayload = {
  user: {
    githubUsername: "attacker",
    accounts: [{ provider: "github", providerAccountId: "99999" }],
  },
};

type Callbacks = NonNullable<typeof authOptions.callbacks>;
type JwtArgs = Parameters<NonNullable<Callbacks["jwt"]>>[0];
type SessionArgs = Parameters<NonNullable<Callbacks["session"]>>[0];

const callbacks: Callbacks = authOptions.callbacks ?? {};

const runJwt = (token: JWT, session: unknown) => {
  if (!callbacks.jwt) throw new Error("no jwt callback configured");
  return callbacks.jwt({ token, trigger: "update", session } as unknown as JwtArgs);
};

const runSession = (session: unknown, token: unknown) => {
  if (!callbacks.session) throw new Error("no session callback configured");
  return callbacks.session({ session, token } as unknown as SessionArgs);
};

const sessionShell = (overrides: Record<string, unknown> = {}) =>
  ({
    user: { id: "user-1", email: "owner@example.com", ...overrides },
    expires: new Date(Date.now() + 60_000).toISOString(),
  }) as unknown as Session;

describe("auth.config jwt callback", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("ignores githubUsername in a client-supplied update payload", async () => {
    const token = { id: "user-1", githubUsername: "real-owner" } as unknown as JWT;

    const result = await runJwt(token, forgedUpdatePayload);

    expect(result?.githubUsername).toBe("real-owner");
  });

  it("ignores accounts in a client-supplied update payload", async () => {
    const token = { id: "user-1" } as unknown as JWT;

    const result = await runJwt(token, forgedUpdatePayload);

    expect(result?.accounts).toBeUndefined();
  });

  it("still applies the display fields an update payload is allowed to set", async () => {
    // Guards against the fix above being read as "update() does nothing".
    const token = { id: "user-1" } as unknown as JWT;

    const result = await runJwt(token, { theme: "dark", bio: "hi" });

    expect(result?.theme).toBe("dark");
    expect(result?.bio).toBe("hi");
  });
});

describe("auth.config session callback", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.isAdmin.mockResolvedValue(false);
  });

  it("returns the GitHub username and accounts on record, not the ones on the token", async () => {
    mocks.findFirst.mockResolvedValue({
      githubUsername: "real-owner",
      accounts: [{ provider: "google", providerAccountId: "1" }],
    });

    const result = await runSession(sessionShell(), {
      id: "user-1",
      githubUsername: "attacker",
      accounts: [{ provider: "github", providerAccountId: "99999" }],
    });

    expect(result.user.githubUsername).toBe("real-owner");
    expect(result.user.accounts).toEqual([{ provider: "google", providerAccountId: "1" }]);
  });

  it("reports no GitHub connection when the database has no username", async () => {
    mocks.findFirst.mockResolvedValue({ githubUsername: null, accounts: [] });

    const result = await runSession(sessionShell(), {
      id: "user-1",
      githubUsername: "attacker",
    });

    expect(result.user.githubUsername).toBeNull();
    expect(result.user.accounts).toEqual([]);
  });

  it("keeps the sign-in value when there is no row to read", async () => {
    // Deployments with no database never populate either field from a client,
    // so the token (written at sign-in) stays authoritative.
    mocks.findFirst.mockResolvedValue(undefined);

    const result = await runSession(sessionShell(), {
      id: "user-1",
      githubUsername: "real-owner",
    });

    expect(result.user.githubUsername).toBe("real-owner");
  });

  it("does not query the database for a guest session", async () => {
    const result = await runSession(sessionShell(), { id: "guest-1", isGuest: true });

    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(result.user.accounts).toBeUndefined();
  });
});
