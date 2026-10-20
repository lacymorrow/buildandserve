"use server";

import { auth } from "@/server/auth";
import { db } from "@/server/db";
import { users } from "@/server/db/schema";
import { isAdmin } from "@/server/services/admin-service";
import {
  grantGitHubAccess,
  pendingCollaboratorEmail,
  revokeGitHubAccess,
} from "@/server/services/github/github-service";

/**
 * Both actions below reach the admin GitHub token and can invite or remove a
 * collaborator on the private repository, so each one authorizes its own caller.
 *
 * The `(admin)` layout is not the gate. A layout only guards page *rendering*,
 * and a server action is invoked by POSTing its action id to any route, so the
 * layout never runs for one. These action ids ship in a public client chunk.
 *
 * `auth()` is deliberately called without `protect`: the protected form
 * redirects, and a redirect is the wrong answer for a caller that expects the
 * `{ success, error }` shape both UI components already handle.
 */
const callerIsAdmin = async () => {
  const session = await auth();
  const email = session?.user?.email;
  if (!email) {
    return false;
  }
  return await isAdmin({ email });
};

const unauthorized = { success: false, error: "Unauthorized: Admin access required" } as const;

export async function revokeGitHubAccessAction(userId: string) {
  if (!(await callerIsAdmin())) {
    return unauthorized;
  }

  try {
    await revokeGitHubAccess(userId);
    return { success: true };
  } catch (error) {
    console.error("Failed to revoke GitHub access:", error);
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error occurred",
    };
  }
}

export async function addCollaboratorAction(githubUsername: string) {
  if (!(await callerIsAdmin())) {
    return unauthorized;
  }

  try {
    if (!githubUsername?.trim()) {
      return { success: false, error: "GitHub username is required" };
    }
    const trimmed = githubUsername.trim();
    await grantGitHubAccess({ githubUsername: trimmed });

    // Insert a stub user so the invite can be revoked before acceptance.
    // emailVerified stays null: this is a synthetic placeholder address and
    // nobody has signed in through it yet. Passed explicitly because a
    // database created before LAC-4100 still defaults the column to now.
    await db
      ?.insert(users)
      .values({
        email: pendingCollaboratorEmail(trimmed),
        name: trimmed,
        githubUsername: trimmed,
        emailVerified: null,
      })
      .onConflictDoUpdate({
        target: users.email,
        set: { githubUsername: trimmed, updatedAt: new Date() },
      });

    return { success: true };
  } catch (error) {
    console.error("Failed to add collaborator:", error);
    const message = error instanceof Error ? error.message : "Unknown error occurred";
    const isBadCredentials =
      message.toLowerCase().includes("bad credentials") || message.includes("401");
    return {
      success: false,
      error: isBadCredentials
        ? "Bad credentials — check that GITHUB_ACCESS_TOKEN is set and has the 'repo' scope."
        : message,
    };
  }
}
