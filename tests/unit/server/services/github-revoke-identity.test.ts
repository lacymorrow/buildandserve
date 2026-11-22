/**
 * Regression tests for LAC-5302.
 *
 * `revokeGitHubAccess` decided whether to skip the collaborator removal by
 * comparing `users.githubUsername` to the delivery repo's owner, and answered
 * `true` when it skipped. That made an access-control decision on a mutable
 * display column and reported a no-op as a success.
 *
 * These tests pin the two halves of the fix:
 *
 * 1. the owner-skip is selected by the OAuth-verified identity (the numeric
 *    GitHub account id on the linked `accounts` row), not by the column, so a
 *    row whose stored username is the owner but whose verified login is someone
 *    else is still removed, under their real login;
 * 2. a revoke that removed nobody never reports itself as a removal.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const DELIVERY = { owner: "lacymorrow", repo: "shipkit" };

const mocks = vi.hoisted(() => ({
  env: {
    NEXT_PUBLIC_FEATURE_GITHUB_API_ENABLED: true,
    GITHUB_ACCESS_TOKEN: "ghp_token_for_tests",
  },
  listInvitations: vi.fn(),
  deleteInvitation: vi.fn(),
  removeCollaborator: vi.fn(),
  listDeployments: vi.fn(),
  getById: vi.fn(),
  findFirstUser: vi.fn(),
  findFirstAccount: vi.fn(),
  set: vi.fn(),
  deleteWhere: vi.fn(),
}));

vi.mock("@/env", () => ({ env: mocks.env }));

vi.mock("@octokit/rest", () => ({
  Octokit: class {
    rest = {
      repos: {
        get: vi.fn(),
        getCollaboratorPermissionLevel: vi.fn(),
        addCollaborator: vi.fn(),
        listInvitations: mocks.listInvitations,
        deleteInvitation: mocks.deleteInvitation,
        removeCollaborator: mocks.removeCollaborator,
        listDeployments: mocks.listDeployments,
      },
      users: {
        getByUsername: vi.fn(),
        getById: mocks.getById,
      },
    };
  },
}));

vi.mock("@/server/db", () => {
  const where = vi.fn().mockResolvedValue(undefined);
  const set = (values: unknown) => {
    mocks.set(values);
    return { where };
  };
  return {
    db: {
      query: {
        users: { findFirst: mocks.findFirstUser },
        accounts: { findFirst: mocks.findFirstAccount },
      },
      update: () => ({ set }),
      delete: () => ({ where: mocks.deleteWhere }),
    },
  };
});

const importService = async () => await import("@/server/services/github/github-service");

/** A row whose stored username claims to be the delivery repo's owner. */
const rowClaimingOwner = {
  id: "attacker-1",
  githubUsername: DELIVERY.owner,
  email: "attacker@example.com",
};

describe("revokeGitHubAccess identity (LAC-5302)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    mocks.listDeployments.mockResolvedValue({ data: [] });
    mocks.listInvitations.mockResolvedValue({ data: [] });
    mocks.removeCollaborator.mockResolvedValue({ status: 204 });
    mocks.deleteWhere.mockResolvedValue(undefined);
  });

  it("removes the verified login when the stored username claims to be the owner", async () => {
    mocks.findFirstUser.mockResolvedValue(rowClaimingOwner);
    // The linked OAuth account is the only identity the server can prove, and
    // GitHub says that numeric id belongs to `attacker`, not to the owner.
    mocks.findFirstAccount.mockResolvedValue({ providerAccountId: "987654" });
    mocks.getById.mockResolvedValue({ data: { login: "attacker" } });

    const { revokeGitHubAccess } = await importService();
    const outcome = await revokeGitHubAccess("attacker-1");

    expect(mocks.getById).toHaveBeenCalledWith({ account_id: 987654 });
    expect(mocks.removeCollaborator).toHaveBeenCalledWith({
      ...DELIVERY,
      username: "attacker",
    });
    expect(outcome).toEqual({
      status: "revoked",
      githubUsername: "attacker",
      removedCollaborator: true,
      canceledInvitation: false,
    });
  });

  it("cancels a pending invitation under the verified login, not the stored one", async () => {
    mocks.findFirstUser.mockResolvedValue(rowClaimingOwner);
    mocks.findFirstAccount.mockResolvedValue({ providerAccountId: "987654" });
    mocks.getById.mockResolvedValue({ data: { login: "attacker" } });
    mocks.listInvitations.mockResolvedValue({
      data: [{ id: 11, invitee: { login: "attacker" } }],
    });
    mocks.deleteInvitation.mockResolvedValue({ status: 204 });

    const { revokeGitHubAccess } = await importService();
    const outcome = await revokeGitHubAccess("attacker-1");

    expect(mocks.deleteInvitation).toHaveBeenCalledWith({ ...DELIVERY, invitation_id: 11 });
    expect(outcome).toMatchObject({ status: "revoked", canceledInvitation: true });
  });

  it("skips only the genuinely verified owner, and says it removed nobody", async () => {
    mocks.findFirstUser.mockResolvedValue({
      id: "owner-1",
      githubUsername: DELIVERY.owner,
      email: "me@lacymorrow.com",
    });
    mocks.findFirstAccount.mockResolvedValue({ providerAccountId: "1" });
    mocks.getById.mockResolvedValue({ data: { login: DELIVERY.owner } });

    const { revokeGitHubAccess } = await importService();
    const outcome = await revokeGitHubAccess("owner-1");

    expect(mocks.removeCollaborator).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      status: "skipped",
      reason: "delivery_repo_owner",
      githubUsername: DELIVERY.owner,
    });
    // The link is still cleared: for the real owner this call is a disconnect.
    expect(mocks.set).toHaveBeenCalledWith(expect.objectContaining({ githubUsername: null }));
  });

  it("skips an admin-created stub for the owner, which has no OAuth account to verify", async () => {
    mocks.findFirstUser.mockResolvedValue({
      id: "stub-1",
      githubUsername: DELIVERY.owner,
      email: `github:${DELIVERY.owner}@pending.local`,
    });
    mocks.findFirstAccount.mockResolvedValue(undefined);

    const { revokeGitHubAccess } = await importService();
    const outcome = await revokeGitHubAccess("stub-1");

    expect(mocks.getById).not.toHaveBeenCalled();
    expect(mocks.removeCollaborator).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ status: "skipped", reason: "delivery_repo_owner" });
  });

  it("attempts the removal when a linked account cannot be verified, rather than skipping", async () => {
    mocks.findFirstUser.mockResolvedValue(rowClaimingOwner);
    mocks.findFirstAccount.mockResolvedValue({ providerAccountId: "987654" });
    // GitHub would not answer. Unknown is not a match: failing towards
    // revocation is the safe direction, and a refusal is at least visible.
    mocks.getById.mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 }));

    const { revokeGitHubAccess } = await importService();
    const outcome = await revokeGitHubAccess("attacker-1");

    expect(mocks.removeCollaborator).toHaveBeenCalledWith({
      ...DELIVERY,
      username: DELIVERY.owner,
    });
    expect(outcome).toMatchObject({ status: "revoked", removedCollaborator: true });
  });

  it("reports a 404 removal as having removed nobody", async () => {
    mocks.findFirstUser.mockResolvedValue({
      id: "user-9",
      githubUsername: "buyer",
      email: "buyer@example.com",
    });
    mocks.findFirstAccount.mockResolvedValue(undefined);
    mocks.removeCollaborator.mockResolvedValue({ status: 404 });

    const { revokeGitHubAccess } = await importService();

    expect(await revokeGitHubAccess("user-9")).toEqual({
      status: "revoked",
      githubUsername: "buyer",
      removedCollaborator: false,
      canceledInvitation: false,
    });
  });

  it("reports a user with no stored username as a skip, not a revoke", async () => {
    mocks.findFirstUser.mockResolvedValue({
      id: "user-10",
      githubUsername: null,
      email: "nobody@example.com",
    });

    const { revokeGitHubAccess } = await importService();

    expect(await revokeGitHubAccess("user-10")).toEqual({
      status: "skipped",
      reason: "no_github_identity",
      githubUsername: null,
    });
    expect(mocks.removeCollaborator).not.toHaveBeenCalled();
  });

  it("reports a disabled GitHub integration as a skip, not a revoke", async () => {
    mocks.env.NEXT_PUBLIC_FEATURE_GITHUB_API_ENABLED = false;
    try {
      const { revokeGitHubAccess } = await importService();

      expect(await revokeGitHubAccess("user-11")).toEqual({
        status: "skipped",
        reason: "service_disabled",
        githubUsername: null,
      });
    } finally {
      mocks.env.NEXT_PUBLIC_FEATURE_GITHUB_API_ENABLED = true;
    }
  });
});
