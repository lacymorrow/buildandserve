/**
 * Regression tests for LAC-5194.
 *
 * The production GITHUB_ACCESS_TOKEN was a revoked classic PAT for an unknown
 * stretch. GitHub answered every call with 401 "Bad credentials", and the
 * service read that as "this user is not a collaborator yet": every buyer's
 * repo access grant no-opped, the sign-in callback swallowed the error, and the
 * download page still told the buyer they were connected and could clone.
 *
 * These tests fail if a rejected server credential is ever again mistaken for a
 * fact about the user.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: {
    NEXT_PUBLIC_FEATURE_GITHUB_API_ENABLED: true,
    GITHUB_ACCESS_TOKEN: "ghp_revoked_token_for_tests",
  },
  getCollaboratorPermissionLevel: vi.fn(),
  addCollaborator: vi.fn(),
  listInvitations: vi.fn(),
}));

vi.mock("@/env", () => ({ env: mocks.env }));

vi.mock("@octokit/rest", () => ({
  Octokit: class {
    rest = {
      repos: {
        getCollaboratorPermissionLevel: mocks.getCollaboratorPermissionLevel,
        addCollaborator: mocks.addCollaborator,
        listInvitations: mocks.listInvitations,
      },
    };
  },
}));

vi.mock("@/server/db", () => ({ db: null }));

/** Shaped like the HttpError @octokit/rest throws for a dead or revoked token. */
const badCredentials = () => Object.assign(new Error("Bad credentials"), { status: 401 });

/** A user who simply is not a collaborator. GitHub answers 404, not 401. */
const notFound = () => Object.assign(new Error("Not Found"), { status: 404 });

const importService = async () => await import("@/server/services/github/github-service");

describe("GitHub credential rejection (LAC-5194)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  describe("isGitHubCredentialRejected", () => {
    it("recognises a 401 from a dead token", async () => {
      const { isGitHubCredentialRejected } = await importService();
      expect(isGitHubCredentialRejected(badCredentials())).toBe(true);
    });

    it("recognises a 403 from a token whose scopes were narrowed", async () => {
      const { isGitHubCredentialRejected } = await importService();
      expect(
        isGitHubCredentialRejected(Object.assign(new Error("Forbidden"), { status: 403 }))
      ).toBe(true);
    });

    it("does not claim a 404 is a credential problem", async () => {
      const { isGitHubCredentialRejected } = await importService();
      expect(isGitHubCredentialRejected(notFound())).toBe(false);
    });

    // A rate limit is also a 403. Rotating the token would not fix it, and
    // telling an operator to rotate sends them down the wrong path.
    it("does not mistake a secondary rate limit for a dead credential", async () => {
      const { isGitHubCredentialRejected } = await importService();
      expect(
        isGitHubCredentialRejected(
          Object.assign(new Error("You have exceeded a secondary rate limit"), { status: 403 })
        )
      ).toBe(false);
      expect(
        isGitHubCredentialRejected(
          Object.assign(new Error("API rate limit exceeded for user ID 1"), { status: 403 })
        )
      ).toBe(false);
    });
  });

  describe("grantGitHubAccess", () => {
    /*
     * `admin-invite` keeps these cases off the entitlement lookup: what they
     * assert is which repo is touched and how a rejected credential is read,
     * not the policy gate. The gate has its own suite in
     * `github-grant-authority.test.ts`.
     */
    it("rejects rather than returning a success value when the credential is dead", async () => {
      mocks.getCollaboratorPermissionLevel.mockRejectedValue(badCredentials());
      const { grantGitHubAccess } = await importService();

      // This is already true today and must stay true: every caller swallows
      // the rejection, so a silent `false`/`true` return here would be
      // indistinguishable from a successful grant.
      await expect(
        grantGitHubAccess({ githubUsername: "buyer", authority: { kind: "admin-invite" } })
      ).rejects.toThrow("Bad credentials");
      expect(mocks.addCollaborator).not.toHaveBeenCalled();
    });

    it("still invites a genuine non-collaborator when the credential works", async () => {
      mocks.getCollaboratorPermissionLevel.mockRejectedValue(notFound());
      mocks.addCollaborator.mockResolvedValue({ status: 201 });
      const { grantGitHubAccess } = await importService();

      await expect(
        grantGitHubAccess({ githubUsername: "buyer", authority: { kind: "admin-invite" } })
      ).resolves.toBe(true);
      expect(mocks.addCollaborator).toHaveBeenCalledTimes(1);
    });
  });

  describe("getRepoAccessStatus", () => {
    it("reports 'unavailable' when GitHub rejects our credential, never 'granted'", async () => {
      mocks.getCollaboratorPermissionLevel.mockRejectedValue(badCredentials());
      mocks.listInvitations.mockRejectedValue(badCredentials());
      const { getRepoAccessStatus } = await importService();

      await expect(getRepoAccessStatus("buyer")).resolves.toBe("unavailable");
    });

    it("reports 'granted' for a real collaborator", async () => {
      mocks.getCollaboratorPermissionLevel.mockResolvedValue({ data: { permission: "read" } });
      const { getRepoAccessStatus } = await importService();

      await expect(getRepoAccessStatus("buyer")).resolves.toBe("granted");
      expect(mocks.listInvitations).not.toHaveBeenCalled();
    });

    it("reports 'pending' for a buyer who was invited but has not accepted", async () => {
      mocks.getCollaboratorPermissionLevel.mockResolvedValue({ data: { permission: "none" } });
      mocks.listInvitations.mockResolvedValue({ data: [{ invitee: { login: "Buyer" } }] });
      const { getRepoAccessStatus } = await importService();

      await expect(getRepoAccessStatus("buyer")).resolves.toBe("pending");
    });

    it("reports 'none' when there is neither access nor an invitation", async () => {
      mocks.getCollaboratorPermissionLevel.mockRejectedValue(notFound());
      mocks.listInvitations.mockResolvedValue({ data: [] });
      const { getRepoAccessStatus } = await importService();

      await expect(getRepoAccessStatus("buyer")).resolves.toBe("none");
    });
  });
});
