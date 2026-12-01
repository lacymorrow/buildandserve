import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  isAdmin: vi.fn(),
  grantGitHubAccess: vi.fn(),
  revokeGitHubAccess: vi.fn(),
  insert: vi.fn(),
  onConflictDoUpdate: vi.fn(),
}));

vi.mock("@/server/auth", () => ({ auth: mocks.auth }));

vi.mock("@/server/services/admin-service", () => ({ isAdmin: mocks.isAdmin }));

vi.mock("@/server/db", () => ({
  db: {
    insert: mocks.insert.mockImplementation(() => ({
      values: () => ({ onConflictDoUpdate: mocks.onConflictDoUpdate }),
    })),
  },
}));

vi.mock("@/server/services/github/github-service", () => ({
  grantGitHubAccess: mocks.grantGitHubAccess,
  revokeGitHubAccess: mocks.revokeGitHubAccess,
  pendingCollaboratorEmail: (username: string) => `github:${username}@pending.local`,
}));

import {
  addCollaboratorAction,
  revokeGitHubAccessAction,
} from "@/app/(app)/(admin)/admin/github/actions";

/**
 * Regression coverage for LAC-5040. Both exports here belong to a `"use server"`
 * module, so each is a public HTTP endpoint invoked by POSTing its action id,
 * and their ids ship in a public client chunk. The only gate used to be the
 * `(admin)` route group layout, which guards page *rendering* and never runs for
 * a server action: an unauthenticated caller could invite any GitHub account to
 * the private repo, or revoke any existing collaborator.
 *
 * The assertions that matter are the negative ones: the GitHub service must not
 * be reached and no `users` row may be written. A refusal that still performed
 * the grant would be worse than no refusal at all.
 */
describe("admin GitHub actions authorization", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.insert.mockImplementation(() => ({
      values: () => ({ onConflictDoUpdate: mocks.onConflictDoUpdate }),
    }));
    mocks.onConflictDoUpdate.mockResolvedValue(undefined);
    mocks.grantGitHubAccess.mockResolvedValue(undefined);
    mocks.revokeGitHubAccess.mockResolvedValue({
      status: "revoked",
      githubUsername: "collaborator",
      removedCollaborator: true,
      canceledInvitation: false,
    });
  });

  describe("addCollaboratorAction", () => {
    it("refuses an unauthenticated caller", async () => {
      mocks.auth.mockResolvedValue(null);

      const result = await addCollaboratorAction("attacker");

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/admin/i);
      expect(mocks.grantGitHubAccess).not.toHaveBeenCalled();
      expect(mocks.insert).not.toHaveBeenCalled();
      // No session means there is nothing to resolve admin status against.
      expect(mocks.isAdmin).not.toHaveBeenCalled();
    });

    it("refuses an authenticated caller who is not an admin", async () => {
      mocks.auth.mockResolvedValue({ user: { id: "user-1", email: "user@example.com" } });
      mocks.isAdmin.mockResolvedValue(false);

      const result = await addCollaboratorAction("attacker");

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/admin/i);
      expect(mocks.grantGitHubAccess).not.toHaveBeenCalled();
      expect(mocks.insert).not.toHaveBeenCalled();
      // The gate consults the real admin service with the session's own email
      // and id, never an address supplied by the caller. The id matters: it
      // lets `isAdmin` resolve the caller by primary key rather than by an
      // email that may name more than one row (LAC-5087).
      expect(mocks.isAdmin).toHaveBeenCalledWith({ email: "user@example.com", userId: "user-1" });
    });

    it("refuses a session that carries no email, without consulting the admin service", async () => {
      mocks.auth.mockResolvedValue({ user: { id: "user-1" } });

      const result = await addCollaboratorAction("attacker");

      expect(result.success).toBe(false);
      expect(mocks.grantGitHubAccess).not.toHaveBeenCalled();
      expect(mocks.isAdmin).not.toHaveBeenCalled();
    });

    it("grants access for an admin", async () => {
      mocks.auth.mockResolvedValue({ user: { id: "admin-1", email: "admin@example.com" } });
      mocks.isAdmin.mockResolvedValue(true);

      const result = await addCollaboratorAction("  invitee  ");

      expect(result).toEqual({ success: true });
      expect(mocks.grantGitHubAccess).toHaveBeenCalledWith({
        githubUsername: "invitee",
        // Comping access is this surface's job; `callerIsAdmin` is the gate.
        authority: { kind: "admin-invite" },
      });
      expect(mocks.insert).toHaveBeenCalled();
    });

    it("still rejects an empty username for an admin", async () => {
      mocks.auth.mockResolvedValue({ user: { id: "admin-1", email: "admin@example.com" } });
      mocks.isAdmin.mockResolvedValue(true);

      const result = await addCollaboratorAction("   ");

      expect(result).toEqual({ success: false, error: "GitHub username is required" });
      expect(mocks.grantGitHubAccess).not.toHaveBeenCalled();
    });
  });

  describe("revokeGitHubAccessAction", () => {
    it("refuses an unauthenticated caller", async () => {
      mocks.auth.mockResolvedValue(null);

      const result = await revokeGitHubAccessAction("victim-user-id");

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/admin/i);
      expect(mocks.revokeGitHubAccess).not.toHaveBeenCalled();
      expect(mocks.isAdmin).not.toHaveBeenCalled();
    });

    it("refuses an authenticated caller who is not an admin", async () => {
      mocks.auth.mockResolvedValue({ user: { id: "user-1", email: "user@example.com" } });
      mocks.isAdmin.mockResolvedValue(false);

      const result = await revokeGitHubAccessAction("victim-user-id");

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/admin/i);
      expect(mocks.revokeGitHubAccess).not.toHaveBeenCalled();
      expect(mocks.isAdmin).toHaveBeenCalledWith({ email: "user@example.com", userId: "user-1" });
    });

    it("revokes for an admin", async () => {
      mocks.auth.mockResolvedValue({ user: { id: "admin-1", email: "admin@example.com" } });
      mocks.isAdmin.mockResolvedValue(true);

      const result = await revokeGitHubAccessAction("collaborator-user-id");

      expect(result).toEqual({ success: true });
      expect(mocks.revokeGitHubAccess).toHaveBeenCalledWith("collaborator-user-id");
    });

    /*
     * The action used to answer `{ success: true }` whatever the service
     * returned, so the owner-skip branch (which removes nobody) reported a
     * successful revoke to the operator. LAC-5302.
     */
    it("reports the owner-skip as a failure, naming the reason", async () => {
      mocks.auth.mockResolvedValue({ user: { id: "admin-1", email: "admin@example.com" } });
      mocks.isAdmin.mockResolvedValue(true);
      mocks.revokeGitHubAccess.mockResolvedValue({
        status: "skipped",
        reason: "delivery_repo_owner",
        githubUsername: "lacymorrow",
      });

      const result = await revokeGitHubAccessAction("owner-user-id");

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/owns the delivery repository/i);
    });

    it("warns rather than claiming a removal when GitHub had nothing to remove", async () => {
      mocks.auth.mockResolvedValue({ user: { id: "admin-1", email: "admin@example.com" } });
      mocks.isAdmin.mockResolvedValue(true);
      mocks.revokeGitHubAccess.mockResolvedValue({
        status: "revoked",
        githubUsername: "buyer",
        removedCollaborator: false,
        canceledInvitation: false,
      });

      const result = await revokeGitHubAccessAction("buyer-user-id");

      expect(result.success).toBe(true);
      expect(result.warning).toMatch(/nothing was removed/i);
    });

    it("reports a disabled GitHub integration as a failure", async () => {
      mocks.auth.mockResolvedValue({ user: { id: "admin-1", email: "admin@example.com" } });
      mocks.isAdmin.mockResolvedValue(true);
      mocks.revokeGitHubAccess.mockResolvedValue({
        status: "skipped",
        reason: "service_disabled",
        githubUsername: null,
      });

      const result = await revokeGitHubAccessAction("collaborator-user-id");

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/disabled/i);
    });
  });
});
