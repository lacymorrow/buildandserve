import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  findFirst: vi.fn(),
  updateSet: vi.fn(),
  updateWhere: vi.fn(),
  grantGitHubAccess: vi.fn(),
  verifyAndStoreGitHubUsername: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

vi.mock("@/server/auth", () => ({ auth: mocks.auth }));

vi.mock("@/server/db", () => ({
  db: {
    query: { users: { findFirst: mocks.findFirst } },
    update: vi.fn(() => ({
      set: mocks.updateSet.mockImplementation(() => ({ where: mocks.updateWhere })),
    })),
    delete: vi.fn(() => ({ where: vi.fn() })),
  },
}));

vi.mock("@/server/services/github/github-service", () => ({
  grantGitHubAccess: mocks.grantGitHubAccess,
  revokeGitHubAccess: vi.fn(),
  verifyAndStoreGitHubUsername: mocks.verifyAndStoreGitHubUsername,
}));

vi.mock("@/server/services/rbac", () => ({
  rbacService: { getAllUserRoles: vi.fn() },
}));

import { connectGitHub } from "@/server/actions/github";

/**
 * Regression coverage for LAC-5034. `connectGitHub` is an export of a
 * `"use server"` module, so it is a public HTTP endpoint and anything it reads
 * off its caller is attacker-controlled. It used to take the GitHub username
 * straight from the argument and hand it to `grantGitHubAccess()`, which
 * invites that account as a collaborator on the private repository.
 */
describe("connectGitHub", () => {
  const savedToken = process.env.GITHUB_ACCESS_TOKEN;

  beforeEach(() => {
    vi.resetAllMocks();
    // `connectGitHub` refuses before anything else when GITHUB_API is off
    // (LAC-5095), and a bare test environment has no token. These cases are
    // about what the action does once it is allowed to run.
    process.env.GITHUB_ACCESS_TOKEN = "gho_test";
    delete process.env.DISABLE_GITHUB_API;
    mocks.auth.mockResolvedValue({ user: { id: "user-1" } });
    mocks.updateWhere.mockResolvedValue(undefined);
    mocks.verifyAndStoreGitHubUsername.mockResolvedValue(true);
  });

  afterEach(() => {
    if (savedToken === undefined) delete process.env.GITHUB_ACCESS_TOKEN;
    else process.env.GITHUB_ACCESS_TOKEN = savedToken;
  });

  it("grants access to the username on record, ignoring anything the caller sends", async () => {
    mocks.findFirst.mockResolvedValue({
      githubUsername: "real-owner",
      metadata: null,
      accounts: [{ provider: "github", providerAccountId: "123", access_token: "gho_real" }],
    });

    // The signature takes no arguments; an HTTP caller can still send some.
    await (connectGitHub as (...args: unknown[]) => Promise<unknown>)({
      githubId: "99999",
      githubUsername: "attacker",
      accessToken: "gho_attacker",
    });

    expect(mocks.verifyAndStoreGitHubUsername).toHaveBeenCalledWith("user-1", "real-owner");
    expect(mocks.grantGitHubAccess).not.toHaveBeenCalled();
  });

  it("stores the GitHub id and token from the linked account row", async () => {
    mocks.findFirst.mockResolvedValue({
      githubUsername: "real-owner",
      metadata: JSON.stringify({ providers: { vercel: { id: "v1" } } }),
      accounts: [{ provider: "github", providerAccountId: "123", access_token: "gho_real" }],
    });

    await (connectGitHub as (...args: unknown[]) => Promise<unknown>)({
      githubId: "99999",
      githubUsername: "attacker",
      accessToken: "gho_attacker",
    });

    const written = JSON.parse(mocks.updateSet.mock.calls[0]?.[0]?.metadata as string);
    expect(written.providers.github).toEqual({ id: "123", accessToken: "gho_real" });
    // Unrelated providers survive the merge.
    expect(written.providers.vercel).toEqual({ id: "v1" });
    // The username column is not rewritten from here.
    expect(mocks.updateSet.mock.calls[0]?.[0]).not.toHaveProperty("githubUsername");
  });

  it("refuses when the user has no linked GitHub account", async () => {
    mocks.findFirst.mockResolvedValue({
      githubUsername: "real-owner",
      metadata: null,
      accounts: [{ provider: "google", providerAccountId: "1", access_token: null }],
    });

    await expect(
      (connectGitHub as (...args: unknown[]) => Promise<unknown>)({
        githubUsername: "attacker",
      })
    ).rejects.toThrow("No GitHub account connected");
    expect(mocks.verifyAndStoreGitHubUsername).not.toHaveBeenCalled();
  });

  it("refuses when there is no username on record", async () => {
    mocks.findFirst.mockResolvedValue({
      githubUsername: null,
      metadata: null,
      accounts: [{ provider: "github", providerAccountId: "123", access_token: "gho_real" }],
    });

    await expect(connectGitHub()).rejects.toThrow("No GitHub username on record");
    expect(mocks.verifyAndStoreGitHubUsername).not.toHaveBeenCalled();
  });

  it("refuses an unauthenticated caller", async () => {
    mocks.auth.mockResolvedValue(null);

    await expect(connectGitHub()).rejects.toThrow("Not authenticated");
    expect(mocks.findFirst).not.toHaveBeenCalled();
  });
});
