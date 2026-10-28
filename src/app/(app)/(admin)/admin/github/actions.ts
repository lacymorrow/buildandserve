"use server";

import { auth } from "@/server/auth";
import { db } from "@/server/db";
import { users } from "@/server/db/schema";
import { isAdmin } from "@/server/services/admin-service";
import {
  grantGitHubAccess,
  isGitHubCredentialRejected,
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
  // The user id goes along with the email so `isAdmin` can resolve this
  // caller by primary key instead of by an address that may name more than
  // one row (LAC-5087).
  return await isAdmin({ email, userId: session?.user?.id });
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
    // `admin-invite` skips the entitlement lookup on purpose: comping access is
    // the whole point of this surface, and `callerIsAdmin()` above is the gate.
    await grantGitHubAccess({ githubUsername: trimmed, authority: { kind: "admin-invite" } });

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
    return {
      success: false,
      // The old copy here told the next operator to mint a classic PAT with
      // blanket `repo` scope, which is read and write on every file of every
      // repo that token can see. Inviting a collaborator needs far less than
      // that, so say what it actually needs (LAC-5194).
      error: isGitHubCredentialRejected(error)
        ? "GitHub rejected GITHUB_ACCESS_TOKEN. Rotate it as a fine-grained token scoped to this repository only, with Administration: Read and write. Metadata: Read is added automatically; nothing else is needed."
        : message,
    };
  }
}
