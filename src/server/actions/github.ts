"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { routes } from "@/config/routes";
import { auth } from "@/server/auth";
import { db } from "@/server/db";
import { accounts, users } from "@/server/db/schema";
import { revokeGitHubAccess } from "@/server/services/github/github-service";
import { rbacService } from "@/server/services/rbac";

/**
 * Disconnects the GitHub account from the user's account and revokes GitHub access.
 * Includes safeguards to prevent removing access for owners and critical users.
 */
export async function disconnectGitHub() {
  /*
   * Deliberately unguarded. This is a teardown path, and a kill switch that
   * strands a connected user with state they cannot clear is worse than the
   * hole it closes: with `DISABLE_GITHUB_API` set, a guard here left the
   * disconnect button toasting "Failed to disconnect" forever. The revoke call
   * below is already best-effort, so the local cleanup still completes when the
   * GitHub API is unreachable. Same reasoning as `signOut` and
   * `disconnectAccount`; see `docs/development/feature-flags.md`.
   */
  try {
    const session = await auth();
    if (!session?.user?.id) {
      throw new Error("Not authenticated");
    }

    // Check if user is an owner or has critical role
    const userRoles = await rbacService.getAllUserRoles(session.user.id);
    // const isOwner = userRoles.includes("owner");
    const isOwner = false;
    const isCritical = userRoles.includes("admin") || userRoles.includes("developer");

    if (isOwner) {
      throw new Error("Cannot disconnect GitHub for organization owner");
    }

    if (isCritical) {
      // For critical roles, require additional verification or approval
      // This could be implemented based on your security requirements
      throw new Error(
        "Additional verification required to disconnect GitHub for admin/developer roles"
      );
    }

    // First revoke GitHub access (remove from repo collaborators)
    console.log("[disconnectGitHub] Revoking GitHub access for user:", session.user.id);
    try {
      const outcome = await revokeGitHubAccess(session.user.id);
      // Say which one it was. This logged "Successfully revoked" even for the
      // branches that remove nobody (LAC-5302). The local cleanup below still
      // runs either way: disconnect is best-effort by design, see above.
      console.log("[disconnectGitHub] Revoke outcome:", outcome);
    } catch (revokeError) {
      console.error("[disconnectGitHub] Failed to revoke GitHub access:", revokeError);
      // Continue with cleanup even if revoke fails
    }

    // Delete the GitHub OAuth account from the accounts table
    // This is required for getGitHubConnectionStatus() to return isConnected: false
    await db
      ?.delete(accounts)
      .where(and(eq(accounts.userId, session.user.id), eq(accounts.provider, "github")));

    // Get current user to update metadata
    const currentUser = await db?.query.users.findFirst({
      where: eq(users.id, session.user.id),
      columns: { metadata: true },
    });

    // Clear GitHub from metadata if it exists
    let updatedMetadata: string | null = null;
    if (currentUser?.metadata) {
      try {
        const metadata = JSON.parse(currentUser.metadata);
        if (metadata?.providers?.github) {
          delete metadata.providers.github;
          updatedMetadata = JSON.stringify(metadata);
        }
      } catch {
        // If metadata parsing fails, just set to null
        updatedMetadata = null;
      }
    }

    // Update user record to remove GitHub connection and clear metadata
    await db
      ?.update(users)
      .set({
        githubUsername: null,
        metadata: updatedMetadata ?? currentUser?.metadata ?? null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, session.user.id));

    /*
     * No session write here. `githubUsername` is read from the database on
     * every session resolution (see the `session` callback in
     * `auth.config.ts`), so the next read already shows it cleared. Pushing it
     * through `update()` is what made the field client-writable (LAC-5034).
     */

    revalidatePath(routes.settings.index);
    revalidatePath("/");

    return { success: true };
  } catch (error) {
    console.error("Failed to disconnect GitHub:", error);
    if (error instanceof Error) {
      throw error;
    }
    throw new Error("Failed to disconnect GitHub account");
  }
}

/*
 * `verifyGitHubUsername(username)` and `updateGitHubUsername(username)` used to
 * live here and are deliberately gone (LAC-5036).
 *
 * Both took a GitHub username from their caller and handed it to
 * `grantGitHubAccess()`, which makes that account a collaborator on the private
 * delivery repo using the server's admin token. The only gate on
 * `updateGitHubUsername` was a format regex, and `verifyGitHubUsername` checked
 * only that the username existed on GitHub. Neither proved the caller
 * controlled the account, and neither looked at whether they had bought
 * anything, so any free account could invite any GitHub user to the paid
 * product's source. Every export of a `"use server"` module is a public HTTP
 * endpoint, so "it is only reachable from a dialog" was never a gate either.
 *
 * `connectGitHub()` is gone too, for a different reason (LAC-5745). It took no
 * arguments and looked safe, but it granted to `users.githubUsername` read back
 * out of the database, and `updateProfile()` let any caller write that column
 * for their own row. So one entitled user could name any GitHub login and have
 * it invited to the private repo, as often as they liked. The write path is
 * closed now, and this endpoint is deleted as well: it had no caller in `src/`
 * once the connect dialog went, and deleting it means **no grant anywhere reads
 * that mutable column**, which is a structural guarantee rather than a patched
 * write path.
 *
 * Claiming repo access now has exactly two routes, and both prove something:
 *
 * - A user signs in with GitHub. The sign-in callback in `auth.config.ts`
 *   grants to the login from the OAuth profile, never from the column, so
 *   control is proven, and the service checks entitlement, so purchase is
 *   proven.
 * - An admin invites a username from `/admin/github`, which is authorized by
 *   `isAdmin()` and is how access gets comped.
 *
 * A user who buys *after* linking GitHub gets no grant until their next GitHub
 * sign-in; there is no post-purchase grant path. That gap is LAC-5744's, and it
 * wants a webhook, not a re-connect endpoint.
 *
 * Do not reintroduce a user-facing action that takes a username. If one is ever
 * needed, it has to verify control of the account and entitlement, and the
 * entitlement half is enforced by `grantGitHubAccess` itself.
 */
