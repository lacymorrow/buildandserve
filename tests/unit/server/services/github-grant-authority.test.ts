/**
 * Regression tests for LAC-5036 and LAC-5049.
 *
 * `grantGitHubAccess` hands the server's admin GitHub token a username and
 * makes that account a collaborator on the private delivery repo. It used to do
 * that for whoever asked. Any authenticated user could type an arbitrary
 * username into the connect dialog (LAC-5036), and any free GitHub account that
 * clicked "Sign in with GitHub" was granted from the sign-in callback
 * (LAC-5049). Neither path proved a purchase.
 *
 * The gate now lives on the function itself rather than at its call sites:
 * every caller has to name an authority, and `entitled-user` is verified
 * against `PaymentService` in here. A new call site cannot forget the check,
 * because there is no way to call this without choosing one, and the only
 * choice that skips the payment lookup is spelled `admin-invite`.
 *
 * These assert on whether the GitHub API was reached, not on the return value,
 * because the return value is advisory and every caller swallows it.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const DELIVERY = { owner: "lacymorrow", repo: "shipkit" };

const mocks = vi.hoisted(() => ({
  env: {
    NEXT_PUBLIC_FEATURE_GITHUB_API_ENABLED: true,
    GITHUB_ACCESS_TOKEN: "ghp_token_for_tests",
  },
  getCollaboratorPermissionLevel: vi.fn(),
  addCollaborator: vi.fn(),
  getByUsername: vi.fn(),
  getUserPaymentStatus: vi.fn(),
  set: vi.fn(),
}));

vi.mock("@/env", () => ({ env: mocks.env }));

vi.mock("@octokit/rest", () => ({
  Octokit: class {
    rest = {
      repos: {
        getCollaboratorPermissionLevel: mocks.getCollaboratorPermissionLevel,
        addCollaborator: mocks.addCollaborator,
      },
      users: { getByUsername: mocks.getByUsername },
    };
  },
}));

vi.mock("@/server/services/payment-service", () => ({
  PaymentService: { getUserPaymentStatus: mocks.getUserPaymentStatus },
}));

vi.mock("@/server/db", () => {
  const where = vi.fn().mockResolvedValue(undefined);
  const set = (values: unknown) => {
    mocks.set(values);
    return { where };
  };
  return { db: { update: () => ({ set }) } };
});

const notFound = () => Object.assign(new Error("Not Found"), { status: 404 });

const importService = async () => await import("@/server/services/github/github-service");

/** Nobody is a collaborator yet, and the invite succeeds if it is attempted. */
const repoHasNoCollaborators = () => {
  mocks.getCollaboratorPermissionLevel.mockRejectedValue(notFound());
  mocks.addCollaborator.mockResolvedValue({ status: 201 });
};

describe("grantGitHubAccess authority gate (LAC-5036, LAC-5049)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  describe("entitled-user", () => {
    it("never reaches GitHub for a user with no purchase", async () => {
      repoHasNoCollaborators();
      mocks.getUserPaymentStatus.mockResolvedValue(false);
      const { grantGitHubAccess } = await importService();

      await expect(
        grantGitHubAccess({
          githubUsername: "attacker",
          authority: { kind: "entitled-user", userId: "free-account" },
        })
      ).resolves.toBe(false);

      expect(mocks.addCollaborator).not.toHaveBeenCalled();
      // Not even the read. A denied grant does nothing with the admin token.
      expect(mocks.getCollaboratorPermissionLevel).not.toHaveBeenCalled();
    });

    it("grants when the user has paid", async () => {
      repoHasNoCollaborators();
      mocks.getUserPaymentStatus.mockResolvedValue(true);
      const { grantGitHubAccess } = await importService();

      await expect(
        grantGitHubAccess({
          githubUsername: "buyer",
          authority: { kind: "entitled-user", userId: "user-1" },
        })
      ).resolves.toBe(true);

      expect(mocks.getUserPaymentStatus).toHaveBeenCalledWith("user-1");
      expect(mocks.addCollaborator).toHaveBeenCalledWith({
        ...DELIVERY,
        username: "buyer",
        permission: "read",
      });
    });

    /**
     * Fail closed. An entitlement lookup that throws is not evidence of a
     * purchase, and the thing on the other side of this call is read access to
     * the paid product's source.
     */
    it("refuses when the entitlement lookup throws", async () => {
      repoHasNoCollaborators();
      mocks.getUserPaymentStatus.mockRejectedValue(new Error("database unreachable"));
      const { grantGitHubAccess } = await importService();

      await expect(
        grantGitHubAccess({
          githubUsername: "buyer",
          authority: { kind: "entitled-user", userId: "user-1" },
        })
      ).resolves.toBe(false);

      expect(mocks.addCollaborator).not.toHaveBeenCalled();
    });
  });

  describe("admin-invite", () => {
    /**
     * The one authority that does not require a purchase, so that an admin can
     * still comp access from `/admin/github`. That action authorizes its own
     * caller with `isAdmin()`; this authority is the record of that decision.
     */
    it("grants without consulting payments", async () => {
      repoHasNoCollaborators();
      const { grantGitHubAccess } = await importService();

      await expect(
        grantGitHubAccess({ githubUsername: "invitee", authority: { kind: "admin-invite" } })
      ).resolves.toBe(true);

      expect(mocks.getUserPaymentStatus).not.toHaveBeenCalled();
      expect(mocks.addCollaborator).toHaveBeenCalledWith({
        ...DELIVERY,
        username: "invitee",
        permission: "read",
      });
    });
  });

  describe("verifyAndStoreGitHubUsername", () => {
    it("stores the username but does not invite an unentitled user", async () => {
      repoHasNoCollaborators();
      mocks.getByUsername.mockResolvedValue({ data: { login: "attacker" } });
      mocks.getUserPaymentStatus.mockResolvedValue(false);
      const { verifyAndStoreGitHubUsername } = await importService();

      await verifyAndStoreGitHubUsername("free-account", "attacker");

      expect(mocks.addCollaborator).not.toHaveBeenCalled();
      // The column is profile data and still worth recording: it is what the
      // grant will use once the user actually buys.
      expect(mocks.set).toHaveBeenCalledWith(
        expect.objectContaining({ githubUsername: "attacker" })
      );
    });

    it("invites a buyer", async () => {
      repoHasNoCollaborators();
      mocks.getByUsername.mockResolvedValue({ data: { login: "buyer" } });
      mocks.getUserPaymentStatus.mockResolvedValue(true);
      const { verifyAndStoreGitHubUsername } = await importService();

      await verifyAndStoreGitHubUsername("user-1", "buyer");

      expect(mocks.getUserPaymentStatus).toHaveBeenCalledWith("user-1");
      expect(mocks.addCollaborator).toHaveBeenCalledWith({
        ...DELIVERY,
        username: "buyer",
        permission: "read",
      });
    });
  });
});
