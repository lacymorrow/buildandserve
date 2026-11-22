/**
 * Regression tests for LAC-5299.
 *
 * Every paid-delivery path in the GitHub service used to read `siteConfig.repo`,
 * the PUBLIC marketing repo. These tests assert each one now resolves to
 * `siteConfig.deliveryRepo`, and that the one marketing reader in this file
 * (`getRepoStars`) still resolves to the public one.
 *
 * They assert on the owner/repo pair handed to the GitHub API, not on the config
 * values, so pointing a call site at the wrong field fails here even if the
 * config itself is correct.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const DELIVERY = { owner: "lacymorrow", repo: "shipkit" };
const PUBLIC = { owner: "shipkit-io", repo: "bones" };

const mocks = vi.hoisted(() => ({
  env: {
    NEXT_PUBLIC_FEATURE_GITHUB_API_ENABLED: true,
    GITHUB_ACCESS_TOKEN: "ghp_token_for_tests",
  },
  get: vi.fn(),
  getCollaboratorPermissionLevel: vi.fn(),
  addCollaborator: vi.fn(),
  listInvitations: vi.fn(),
  deleteInvitation: vi.fn(),
  removeCollaborator: vi.fn(),
  listDeployments: vi.fn(),
  getByUsername: vi.fn(),
  getById: vi.fn(),
  findFirst: vi.fn(),
  findFirstAccount: vi.fn(),
  set: vi.fn(),
}));

vi.mock("@/env", () => ({ env: mocks.env }));

vi.mock("@octokit/rest", () => ({
  Octokit: class {
    rest = {
      repos: {
        get: mocks.get,
        getCollaboratorPermissionLevel: mocks.getCollaboratorPermissionLevel,
        addCollaborator: mocks.addCollaborator,
        listInvitations: mocks.listInvitations,
        deleteInvitation: mocks.deleteInvitation,
        removeCollaborator: mocks.removeCollaborator,
        listDeployments: mocks.listDeployments,
      },
      users: {
        getByUsername: mocks.getByUsername,
        getById: mocks.getById,
      },
    };
  },
}));

/**
 * `revokeGitHubAccess` reads the user row and then writes it back, so these
 * tests need a db that answers rather than the `db: null` other suites use.
 * `set` is captured so the owner-skip branch can be checked for its one write.
 */
vi.mock("@/server/db", () => {
  const where = vi.fn().mockResolvedValue(undefined);
  const set = (values: unknown) => {
    mocks.set(values);
    return { where };
  };
  return {
    db: {
      query: {
        users: { findFirst: mocks.findFirst },
        accounts: { findFirst: mocks.findFirstAccount },
      },
      update: () => ({ set }),
      delete: () => ({ where }),
    },
  };
});

const notFound = () => Object.assign(new Error("Not Found"), { status: 404 });

const importService = async () => await import("@/server/services/github/github-service");

describe("GitHub delivery repo resolution (LAC-5299)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  describe("getRepo", () => {
    it("defaults to the delivery repo", async () => {
      mocks.get.mockResolvedValue({ data: { full_name: "lacymorrow/shipkit" } });
      const { getRepo } = await importService();

      await getRepo();

      expect(mocks.get).toHaveBeenCalledWith(DELIVERY);
    });

    // The override signature is load-bearing: it is how the public star count
    // stays on the public repo. Only the defaults moved.
    it("still honours an explicit owner and repo override", async () => {
      mocks.get.mockResolvedValue({ data: {} });
      const { getRepo } = await importService();

      await getRepo("someone-else", "their-repo");

      expect(mocks.get).toHaveBeenCalledWith({ owner: "someone-else", repo: "their-repo" });
    });
  });

  describe("grantGitHubAccess", () => {
    /*
     * `admin-invite` keeps these cases off the entitlement lookup: what they
     * assert is which repo is touched and how a rejected credential is read,
     * not the policy gate. The gate has its own suite in
     * `github-grant-authority.test.ts`.
     */
    it("checks existing access against the delivery repo", async () => {
      mocks.getCollaboratorPermissionLevel.mockResolvedValue({ data: { permission: "read" } });
      const { grantGitHubAccess } = await importService();

      await expect(
        grantGitHubAccess({ githubUsername: "buyer", authority: { kind: "admin-invite" } })
      ).resolves.toBe(true);

      expect(mocks.getCollaboratorPermissionLevel).toHaveBeenCalledWith({
        ...DELIVERY,
        username: "buyer",
      });
    });

    it("invites the buyer to the delivery repo, never to the public one", async () => {
      mocks.getCollaboratorPermissionLevel.mockRejectedValue(notFound());
      mocks.addCollaborator.mockResolvedValue({ status: 201 });
      const { grantGitHubAccess } = await importService();

      await expect(
        grantGitHubAccess({ githubUsername: "buyer", authority: { kind: "admin-invite" } })
      ).resolves.toBe(true);

      expect(mocks.addCollaborator).toHaveBeenCalledWith({
        ...DELIVERY,
        username: "buyer",
        permission: "read",
      });
      expect(mocks.addCollaborator).not.toHaveBeenCalledWith(
        expect.objectContaining({ owner: PUBLIC.owner })
      );
    });
  });

  describe("getRepoAccessStatus", () => {
    it("asks about the delivery repo for both access and invitations", async () => {
      mocks.getCollaboratorPermissionLevel.mockRejectedValue(notFound());
      mocks.listInvitations.mockResolvedValue({ data: [] });
      const { getRepoAccessStatus } = await importService();

      await expect(getRepoAccessStatus("buyer")).resolves.toBe("none");

      expect(mocks.getCollaboratorPermissionLevel).toHaveBeenCalledWith({
        ...DELIVERY,
        username: "buyer",
      });
      expect(mocks.listInvitations).toHaveBeenCalledWith(DELIVERY);
    });
  });

  describe("revokeGitHubAccess", () => {
    it("cancels the invitation and removes the collaborator on the delivery repo", async () => {
      mocks.findFirst.mockResolvedValue({
        id: "user-1",
        githubUsername: "buyer",
        email: "buyer@example.com",
      });
      mocks.findFirstAccount.mockResolvedValue(undefined);
      mocks.listDeployments.mockResolvedValue({ data: [] });
      mocks.listInvitations.mockResolvedValue({ data: [{ id: 7, invitee: { login: "buyer" } }] });
      mocks.deleteInvitation.mockResolvedValue({ status: 204 });
      mocks.removeCollaborator.mockResolvedValue({ status: 204 });
      const { revokeGitHubAccess } = await importService();

      await revokeGitHubAccess("user-1");

      expect(mocks.listInvitations).toHaveBeenCalledWith(DELIVERY);
      expect(mocks.deleteInvitation).toHaveBeenCalledWith({ ...DELIVERY, invitation_id: 7 });
      expect(mocks.removeCollaborator).toHaveBeenCalledWith({
        ...DELIVERY,
        username: "buyer",
      });
    });

    /**
     * The owner-skip branch. It was dead code before this split, because it
     * compared a user's `githubUsername` to the org `shipkit-io`, which no user
     * account can equal. The delivery repo's owner is `lacymorrow`, a real
     * account, so the branch is now reachable.
     *
     * Skipping the collaborator removal for the owner is intended: GitHub
     * rejects `removeCollaborator` for a repo's owner, and succeeding would be
     * worse than failing.
     *
     * What selects the branch changed in LAC-5302: the verified OAuth identity
     * rather than the stored column, and the answer names itself as a skip
     * instead of returning a bare `true`. The identity half has its own suite
     * in `github-revoke-identity.test.ts`; this case keeps the repo pair under
     * test, which is what this file is for.
     */
    it("skips the collaborator removal for the delivery repo's own owner", async () => {
      mocks.findFirst.mockResolvedValue({
        id: "owner-1",
        githubUsername: DELIVERY.owner,
        email: "me@lacymorrow.com",
      });
      mocks.findFirstAccount.mockResolvedValue({ providerAccountId: "1" });
      mocks.getById.mockResolvedValue({ data: { login: DELIVERY.owner } });
      const { revokeGitHubAccess } = await importService();

      await expect(revokeGitHubAccess("owner-1")).resolves.toEqual({
        status: "skipped",
        reason: "delivery_repo_owner",
        githubUsername: DELIVERY.owner,
      });

      expect(mocks.removeCollaborator).not.toHaveBeenCalled();
      expect(mocks.listInvitations).not.toHaveBeenCalled();
      expect(mocks.listDeployments).not.toHaveBeenCalled();
      expect(mocks.set).toHaveBeenCalledWith(expect.objectContaining({ githubUsername: null }));
    });

    it("does not treat the public repo's owner as the delivery owner", async () => {
      mocks.findFirst.mockResolvedValue({
        id: "user-2",
        githubUsername: PUBLIC.owner,
        email: "someone@example.com",
      });
      mocks.findFirstAccount.mockResolvedValue(undefined);
      mocks.listDeployments.mockResolvedValue({ data: [] });
      mocks.listInvitations.mockResolvedValue({ data: [] });
      mocks.removeCollaborator.mockResolvedValue({ status: 204 });
      const { revokeGitHubAccess } = await importService();

      await revokeGitHubAccess("user-2");

      // `shipkit-io` is not the delivery repo's owner, so it takes the normal
      // path. Guards against the owner-skip branch widening to the public pair.
      expect(mocks.removeCollaborator).toHaveBeenCalledWith({
        ...DELIVERY,
        username: PUBLIC.owner,
      });
    });
  });

  describe("getCollaboratorDetails", () => {
    it("reads the permission level on the delivery repo", async () => {
      mocks.getCollaboratorPermissionLevel.mockResolvedValue({ data: { permission: "read" } });
      mocks.getByUsername.mockResolvedValue({ data: { login: "buyer", id: 1 } });
      const { getCollaboratorDetails } = await importService();

      await getCollaboratorDetails("buyer");

      expect(mocks.getCollaboratorPermissionLevel).toHaveBeenCalledWith({
        ...DELIVERY,
        username: "buyer",
      });
    });
  });

  describe("getRepoStars", () => {
    /**
     * Stars are a marketing number. The public repo has them; a private repo
     * reports 0 to everyone who is not a collaborator, so this one default must
     * NOT follow the delivery split.
     */
    it("defaults to the public repo", async () => {
      mocks.get.mockResolvedValue({ data: { stargazers_count: 42 } });
      const { getRepoStars } = await importService();

      await expect(getRepoStars()).resolves.toBe(42);

      expect(mocks.get).toHaveBeenCalledWith(PUBLIC);
    });
  });
});
