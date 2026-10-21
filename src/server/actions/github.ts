"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { routes } from "@/config/routes";
import { auth } from "@/server/auth";
import { db } from "@/server/db";
import { accounts, users } from "@/server/db/schema";
import { assertFeatureEnabled } from "@/server/feature-guard";
import {
  grantGitHubAccess,
  revokeGitHubAccess,
  verifyAndStoreGitHubUsername,
} from "@/server/services/github/github-service";
import { rbacService } from "@/server/services/rbac";

/**
 * Records the GitHub account already linked to the signed-in user by OAuth and
 * grants that account access to the repository.
 *
 * Takes no arguments on purpose. Every export of a `"use server"` module is a
 * public HTTP endpoint, so an argument is attacker-controlled input, and the
 * username this hands to `grantGitHubAccess()` becomes a collaborator on the
 * private repo. It used to accept the username, the GitHub id and an access
 * token from its caller and write all three through unverified, which let any
 * authenticated user invite an arbitrary GitHub account (LAC-5034).
 *
 * Nothing is read off `session.user` beyond the id either: under the jwt
 * strategy a client can put arbitrary values there via `update()`. The linked
 * `account` row and the `user` row that the OAuth sign-in callback wrote are
 * the only sources.
 */
export async function connectGitHub() {
  // Before the try, and before the session read: `DISABLE_GITHUB_API` hid the
  // connect button and left this endpoint granting repo collaborators.
  assertFeatureEnabled("GITHUB_API");

  try {
    const session = await auth();
    if (!session?.user?.id) {
      throw new Error("Not authenticated");
    }

    const userId = session.user.id;

    const user = await db?.query.users.findFirst({
      where: eq(users.id, userId),
      columns: { githubUsername: true, metadata: true },
      with: {
        accounts: {
          columns: { provider: true, providerAccountId: true, access_token: true },
        },
      },
    });

    if (!user) {
      throw new Error("User not found");
    }

    const githubAccount = user.accounts.find((account) => account.provider === "github");

    if (!githubAccount) {
      throw new Error("No GitHub account connected");
    }

    if (!user.githubUsername) {
      throw new Error("No GitHub username on record. Reconnect GitHub to continue.");
    }

    // Parse existing metadata or create new object
    const currentMetadata = user.metadata ? JSON.parse(user.metadata) : {};

    // Update metadata with GitHub info
    const newMetadata = {
      ...currentMetadata,
      providers: {
        ...currentMetadata.providers,
        github: {
          id: githubAccount.providerAccountId,
          accessToken: githubAccount.access_token ?? null,
        },
      },
    };

    await db
      ?.update(users)
      .set({
        metadata: JSON.stringify(newMetadata),
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));

    try {
      // The verified path: confirms the username still exists on GitHub, grants
      // repository access, and stores it.
      await verifyAndStoreGitHubUsername(userId, user.githubUsername);
    } catch (grantError) {
      console.error("Error granting repository access:", grantError);
      // Don't fail the connection if repo access fails
    }

    revalidatePath(routes.settings.index);
    return { success: true };
  } catch (error) {
    console.error("Failed to connect GitHub:", error);
    if (error instanceof Error) {
      throw error;
    }
    throw new Error("Failed to connect GitHub account");
  }
}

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
      await revokeGitHubAccess(session.user.id);
      console.log("[disconnectGitHub] Successfully revoked GitHub access");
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

/**
 * Verifies a GitHub username exists and stores it for the user
 */
export async function verifyGitHubUsername(username: string) {
  assertFeatureEnabled("GITHUB_API");

  try {
    console.log("Starting GitHub username verification for:", username);
    const session = await auth();
    console.log("Auth session in verifyGitHubUsername:", {
      isAuthenticated: !!session?.user?.id,
      sessionStrategy: process.env.NEXTAUTH_SESSION_STRATEGY ?? "default (jwt)",
      userId: session?.user?.id,
    });

    if (!session?.user?.id) {
      const error = new Error("Not authenticated");
      console.error("Authentication error:", error);
      throw error;
    }

    console.log("Calling verifyAndStoreGitHubUsername with userId:", session.user.id);
    const _success = await verifyAndStoreGitHubUsername(session.user.id, username);
    console.log("GitHub username verification successful");

    // The session callback re-reads `githubUsername` from the database, so the
    // next session read picks this up without a client-supplied payload.

    revalidatePath(routes.settings.index);
    return { success: true, githubUsername: username };
  } catch (error) {
    console.error("Failed to verify GitHub username:", error);
    if (error instanceof Error) {
      throw error;
    }
    throw new Error("Failed to verify GitHub username");
  }
}

/**
 * Manually updates the GitHub username for the currently authenticated user.
 */
export async function updateGitHubUsername(username: string) {
  // A plain column write, but the column only means anything to the repo-access
  // integration, so with the integration off the write is inert.
  assertFeatureEnabled("GITHUB_API");

  try {
    const session = await auth();
    if (!session?.user?.id) {
      throw new Error("Not authenticated");
    }

    // Basic validation for username format (optional but recommended)
    if (!/^[a-z\\d](?:[a-z\\d]|-(?=[a-z\\d])){0,38}$/i.test(username)) {
      throw new Error("Invalid GitHub username format.");
    }

    // TODO: Consider adding GitHub API validation here if needed,
    // similar to verifyAndStoreGitHubUsername, to ensure the username exists.

    await db
      ?.update(users)
      .set({
        githubUsername: username,
        updatedAt: new Date(),
      })
      .where(eq(users.id, session.user.id));

    // Attempt to grant GitHub access with the new username
    try {
      await grantGitHubAccess({ githubUsername: username });
      console.log(`Successfully granted GitHub access for ${username}`);
    } catch (grantError) {
      console.error(`Error granting repository access for ${username}:`, grantError);
      // Optionally: Decide if this error should prevent the overall success
      // For now, we log the error but still consider the username update successful
      // throw new Error("Failed to grant GitHub repository access. Please check the username.");
    }

    // The session callback re-reads `githubUsername` from the database, so the
    // next session read picks this up without a client-supplied payload.

    revalidatePath(routes.settings.index); // Or relevant path

    return { success: true, githubUsername: username };
  } catch (error) {
    console.error("Failed to update GitHub username:", error);
    if (error instanceof Error) {
      throw error; // Re-throw specific errors for client handling
    }
    throw new Error("Failed to update GitHub username");
  }
}
