import { Octokit } from "@octokit/rest";
import { and, eq } from "drizzle-orm";
import { cache } from "react";
import { siteConfig } from "@/config/site-config";
import { env } from "@/env";
import { logger } from "@/lib/logger";
import { db } from "@/server/db";
import { accounts, users } from "@/server/db/schema";
import { authorizeRepoGrant, type GrantAuthority } from "@/server/services/github/grant-authority";

/**
 * GitHub profile information with repository permissions
 */
export interface GitHubProfile {
  login: string;
  avatar_url: string;
  html_url: string;
  name: string;
  bio: string;
  company: string | null;
  blog: string;
  location: string | null;
  email: string | null;
  public_repos: number;
  followers: number;
  following: number;
  permission: string;
}

// Conditionally initialize Octokit
let octokit: Octokit | null = null;
let isInitialized = false;

if (env.NEXT_PUBLIC_FEATURE_GITHUB_API_ENABLED) {
  if (!env.GITHUB_ACCESS_TOKEN) {
    if (!isInitialized) {
      logger.error("GitHub API feature is enabled, but GITHUB_ACCESS_TOKEN is missing.");
      isInitialized = true;
    }
  } else {
    octokit = new Octokit({
      auth: env.GITHUB_ACCESS_TOKEN,
    });
    if (!isInitialized) {
      isInitialized = true;
    }
  }
} else {
  // logger.debug("GitHub API feature is disabled.");
}

// Export the potentially null octokit instance
export { octokit };

/** Placeholder email used for stub users created when manually adding a collaborator */
export const pendingCollaboratorEmail = (username: string) =>
  `github:${username.toLowerCase()}@pending.local`;

// --- Helper Function to check if service is enabled ---
const isGitHubServiceEnabled = (): boolean => {
  if (!octokit) {
    if (env.NEXT_PUBLIC_FEATURE_GITHUB_API_ENABLED) {
      // Log error only if the feature was supposed to be enabled but failed init
      logger.error(
        "GitHub Service was enabled but failed to initialize (likely missing token). Returning disabled state."
      );
    }
    return false;
  }
  return true;
};
// ----------------------------------------------------

/**
 * True when GitHub rejected the server's own GITHUB_ACCESS_TOKEN rather than
 * saying something about the user we asked about.
 *
 * A dead or revoked admin token answers every call with 401 "Bad credentials",
 * and a token whose scopes were narrowed answers with 403. Both mean nothing
 * this service does can succeed until the credential is replaced, so they must
 * never be read as "that user is not a collaborator yet" (LAC-5194: the prod
 * token was 401 for an unknown stretch and every grant no-opped in silence).
 */
export const isGitHubCredentialRejected = (error: unknown): boolean => {
  const status = (error as { status?: number } | null)?.status;
  const message = error instanceof Error ? error.message.toLowerCase() : "";

  // GitHub answers a primary or secondary rate limit with 403 as well, and that
  // is a healthy credential being told to slow down. Rotating the token would
  // not fix it and the operator message would send someone down the wrong path.
  if (message.includes("rate limit") || message.includes("abuse detection")) return false;

  if (status === 401 || status === 403) return true;
  return message.includes("bad credentials");
};

/**
 * What the server can actually prove about a user's access to the delivery repo.
 *
 * - `granted`   the user is a collaborator now
 * - `pending`   an invitation is waiting for them to accept
 * - `none`      no access and no invitation
 * - `unavailable` we could not check, because our own credential was rejected
 */
export type RepoAccessStatus = "granted" | "pending" | "none" | "unavailable";

interface GitHubAccessParams {
  githubUsername: string;
  /**
   * Why this grant is permitted. Required, and checked here rather than at the
   * call site, so that adding a call site means deciding the policy question
   * instead of inheriting a permissive default (LAC-5036, LAC-5049).
   */
  authority: GrantAuthority;
}

/**
 * Fetches a repository from the GitHub API. Cached for 5 minutes.
 *
 * Defaults to the private delivery repo, because every caller that passes no
 * arguments is an admin delivery surface. Pass both arguments to read any other
 * repo; `getRepoStars` does exactly that to stay on the public one.
 */
export const getRepo = cache(async (owner?: string, repo?: string) => {
  if (!isGitHubServiceEnabled()) {
    logger.debug("GitHub Service disabled, skipping getRepo.");
    return null;
  }
  try {
    // Use provided values or fall back to siteConfig defaults
    const repoOwner = owner ?? siteConfig.deliveryRepo.owner;
    const repoName = repo ?? siteConfig.deliveryRepo.name;

    const response = await octokit?.rest.repos.get({
      owner: repoOwner,
      repo: repoName,
    });

    if (!response?.data) {
      logger.error("No response data from GitHub API");
      return null;
    }

    return response.data;
  } catch (error) {
    logger.error("Error fetching GitHub repo:", error);
    return null;
  }
});

/**
 * Grants access to the private repository for a GitHub user
 */
export async function grantGitHubAccess({ githubUsername, authority }: GitHubAccessParams) {
  if (!isGitHubServiceEnabled()) {
    logger.warn("GitHub Service disabled, skipping grantGitHubAccess.");
    // Decide on return type: throw error or return specific status?
    // Returning false for now, indicating failure/disabled.
    return false;
  }

  /*
   * The policy gate, and it comes before every use of the admin token. A
   * refused grant must not even read the collaborator list: the username is
   * caller-supplied on the admin path, and that read would report whether an
   * arbitrary account is a collaborator on the private repo.
   */
  const decision = await authorizeRepoGrant(authority);
  if (!decision.allowed) {
    logger.warn("Skipping grantGitHubAccess: caller is not authorized to claim repo access", {
      githubUsername,
      authority: authority.kind,
      reason: decision.reason,
    });
    return false;
  }

  logger.info("Starting GitHub access grant", {
    githubUsername,
  });

  // Token existence check is implicitly handled by isGitHubServiceEnabled()

  if (!githubUsername) {
    logger.error("GitHub username missing");
    throw new Error("GitHub username is required");
  }

  try {
    // Check if user already has access using admin token
    logger.info("Checking existing repository access", {
      githubUsername,
      repository: `${siteConfig.deliveryRepo.owner}/${siteConfig.deliveryRepo.name}`,
    });

    try {
      const response = await octokit?.rest.repos.getCollaboratorPermissionLevel({
        owner: siteConfig.deliveryRepo.owner,
        repo: siteConfig.deliveryRepo.name,
        username: githubUsername,
      });

      const collaborator = response?.data;

      logger.info("Retrieved collaborator permission level", {
        githubUsername,
        permission: collaborator?.permission,
      });

      if (
        collaborator?.permission === "admin" ||
        collaborator?.permission === "write" ||
        collaborator?.permission === "read"
      ) {
        logger.info("User already has repository access", {
          githubUsername,
          permission: collaborator.permission,
        });
        return true;
      }
    } catch (error) {
      // 404 is expected if user is not a collaborator yet
      if (error instanceof Error && !error.message.includes("Not Found")) {
        throw error;
      }
      logger.info("User is not a collaborator yet", { githubUsername });
    }

    // Verify user token has correct scopes
    // const userScopes = await getTokenScopes(accessToken);
    // logger.info("Verifying user token", {
    // 	githubUsername,
    // 	scopes: userScopes,
    // 	hasRepoScope: userScopes.includes("repo"),
    // });

    // if (!userScopes.includes("repo")) {
    // 	throw new Error("User token missing 'repo' scope");
    // }

    // const userOctokit = new Octokit({
    // 	auth: accessToken,
    // });

    // const { data: user } = await userOctokit.rest.users.getAuthenticated();

    // logger.info("User token verified", {
    // 	providedUsername: githubUsername,
    // 	authenticatedUsername: user.login,
    // });

    const payload = {
      owner: siteConfig.deliveryRepo.owner,
      repo: siteConfig.deliveryRepo.name,
      username: githubUsername,
      permission: "read",
    };

    // Add user as collaborator with write access using admin token
    logger.info("Adding user as repository collaborator", payload);

    await octokit?.rest.repos.addCollaborator(payload);

    logger.info("Successfully added user as repository collaborator", payload);

    return true;
  } catch (error) {
    logger.error("Error granting GitHub access", {
      error,
      githubUsername,
      // Callers swallow this error to keep sign-in alive, so the reason is the
      // only thing left to grep for. "credential_rejected" means GITHUB_ACCESS_TOKEN
      // needs rotating and no grant can succeed until it is.
      reason: isGitHubCredentialRejected(error) ? "credential_rejected" : "grant_failed",
      errorMessage: error instanceof Error ? error.message : "Unknown error",
      errorStack: error instanceof Error ? error.stack : undefined,
    });
    throw error;
  }
}

/**
 * Checks what access a GitHub user really has to the delivery repo.
 *
 * The buyer-facing download page used to infer repo access from the presence of
 * an OAuth link, which is a different fact entirely: the OAuth link exists as
 * soon as the user signs in with GitHub, whether or not the collaborator grant
 * landed. This asks GitHub instead, and reports `unavailable` rather than
 * guessing when our own credential is the thing that failed.
 */
export async function getRepoAccessStatus(githubUsername: string): Promise<RepoAccessStatus> {
  if (!isGitHubServiceEnabled() || !githubUsername) {
    return "unavailable";
  }

  const repo = { owner: siteConfig.deliveryRepo.owner, repo: siteConfig.deliveryRepo.name };

  try {
    const response = await octokit?.rest.repos.getCollaboratorPermissionLevel({
      ...repo,
      username: githubUsername,
    });
    const permission = response?.data?.permission;

    if (permission === "admin" || permission === "write" || permission === "read") {
      return "granted";
    }
  } catch (error) {
    if (isGitHubCredentialRejected(error)) {
      logger.error("Cannot confirm repository access: GitHub rejected our credential", {
        githubUsername,
        reason: "credential_rejected",
        errorMessage: error instanceof Error ? error.message : "Unknown error",
      });
      return "unavailable";
    }
    // Anything else (404 for a non-collaborator included) falls through to the
    // invitation check, which is the only way to tell "invited" from "nothing".
    logger.info("User is not a collaborator, checking for a pending invitation", {
      githubUsername,
    });
  }

  try {
    const invitations = await octokit?.rest.repos.listInvitations(repo);
    const invited = invitations?.data?.some(
      (invitation) => invitation.invitee?.login?.toLowerCase() === githubUsername.toLowerCase()
    );
    return invited ? "pending" : "none";
  } catch (error) {
    if (isGitHubCredentialRejected(error)) {
      logger.error("Cannot list repository invitations: GitHub rejected our credential", {
        githubUsername,
        reason: "credential_rejected",
        errorMessage: error instanceof Error ? error.message : "Unknown error",
      });
      return "unavailable";
    }
    logger.warn("Failed to list repository invitations", {
      githubUsername,
      errorMessage: error instanceof Error ? error.message : "Unknown error",
    });
    return "unavailable";
  }
}

/**
 * What a revoke actually did.
 *
 * `revokeGitHubAccess` used to answer `true`, `false` or `undefined`, and the
 * one branch that removed nobody answered `true`. No caller could tell a real
 * removal from a no-op, so the admin UI toasted "revoked successfully" either
 * way (LAC-5302). Every exit now names itself, and `skipped` always means
 * nobody lost access on GitHub.
 */
export type RevokeOutcome =
  | {
      status: "revoked";
      /** The login the removal was aimed at. */
      githubUsername: string;
      /** GitHub confirmed a collaborator was removed (204, not 404). */
      removedCollaborator: boolean;
      /** A pending invitation was found and cancelled. */
      canceledInvitation: boolean;
    }
  | {
      status: "skipped";
      reason: "service_disabled" | "no_github_identity" | "delivery_repo_owner";
      githubUsername: string | null;
    };

/** The GitHub identity the server can prove, as opposed to the one it stores. */
interface VerifiedGitHubIdentity {
  /** A GitHub OAuth account is linked to this user row. */
  linked: boolean;
  /** The login GitHub reports for that account right now, or null if unknown. */
  login: string | null;
}

/**
 * Resolves the GitHub login this user has actually proven control of.
 *
 * It reads the linked `accounts` row, whose `providerAccountId` is GitHub's own
 * immutable numeric id for the account and is written only by the OAuth sign-in
 * callback, then asks GitHub which login that id currently has. It never reads
 * `users.githubUsername`, which is a mutable display column and not an identity.
 *
 * `linked: false` means there is no OAuth account on the row at all, which is
 * what an admin-invited stub user from `/admin/github` looks like.
 * `linked: true, login: null` means we could not ask GitHub. Callers must read
 * that as "unknown", never as a match or a non-match (LAC-5302).
 */
async function getVerifiedGitHubIdentity(userId: string): Promise<VerifiedGitHubIdentity> {
  const account = await db?.query.accounts.findFirst({
    where: and(eq(accounts.userId, userId), eq(accounts.provider, "github")),
    columns: { providerAccountId: true },
  });

  if (!account?.providerAccountId) {
    return { linked: false, login: null };
  }

  const accountId = Number(account.providerAccountId);
  if (!Number.isInteger(accountId) || accountId <= 0) {
    logger.warn("Linked GitHub account id is not a number; cannot verify the login", {
      userId,
      providerAccountId: account.providerAccountId,
    });
    return { linked: true, login: null };
  }

  try {
    const response = await octokit?.rest.users.getById({ account_id: accountId });
    return { linked: true, login: response?.data?.login ?? null };
  } catch (error) {
    logger.warn("Could not resolve the verified GitHub login for a user", {
      userId,
      accountId,
      credentialRejected: isGitHubCredentialRejected(error),
      errorMessage: error instanceof Error ? error.message : "Unknown error",
    });
    return { linked: true, login: null };
  }
}

/**
 * Revokes GitHub access for a user, with safeguards to prevent dangerous operations
 */
export async function revokeGitHubAccess(userId: string): Promise<RevokeOutcome> {
  if (!isGitHubServiceEnabled()) {
    logger.warn("GitHub Service disabled, skipping revokeGitHubAccess.");
    return { status: "skipped", reason: "service_disabled", githubUsername: null };
  }
  try {
    // Get user details including their GitHub token and username
    const user = await db?.query.users.findFirst({
      where: eq(users.id, userId),
      columns: {
        id: true,
        githubUsername: true,
        email: true,
      },
    });

    if (!user?.githubUsername) {
      logger.warn("No GitHub username found for user - cannot revoke repo access", { userId });
      return { status: "skipped", reason: "no_github_identity", githubUsername: null };
    }

    const ownerLogin = siteConfig.deliveryRepo.owner.toLowerCase();
    const storedLogin = user.githubUsername.toLowerCase();

    /*
     * Who the owner-skip applies to is decided on the verified identity, never
     * on the stored column (LAC-5302). The skip itself is correct -- GitHub
     * rejects `removeCollaborator` for a repo's own owner -- but it is also the
     * one branch that leaves a collaborator in place, so what selects it has to
     * be something the row's own user cannot write. This is the revoke-side
     * mirror of LAC-5745, which took the same column out of every grant path.
     *
     * With no linked OAuth account the row is an admin-created stub, and its
     * username was written by `addCollaboratorAction` under `isAdmin()`, so the
     * column is the only handle there is and it carries admin authority.
     *
     * A linked account we could not resolve is "unknown", so it does NOT select
     * the skip: the removal is attempted instead. Failing towards revocation is
     * the safe direction, and a refusal from GitHub is visible to the caller
     * where a silent skip was not.
     */
    const identity = await getVerifiedGitHubIdentity(userId);
    const isDeliveryOwner = identity.login
      ? identity.login.toLowerCase() === ownerLogin
      : !identity.linked && storedLogin === ownerLogin;

    if (identity.linked && !identity.login && storedLogin === ownerLogin) {
      logger.warn(
        "Stored username is the delivery repo owner but the linked GitHub account could not be verified; attempting the removal rather than skipping it",
        { userId, githubUsername: user.githubUsername }
      );
    }

    if (isDeliveryOwner) {
      // Loud on purpose. Nobody lost repository access here, and the only thing
      // worse than a revoke that cannot run is one that reports success anyway.
      logger.warn("Revoke removed nobody: the target is the delivery repo's own owner", {
        userId,
        githubUsername: user.githubUsername,
        owner: siteConfig.deliveryRepo.owner,
        reason: "delivery_repo_owner",
      });
      // The link is still cleared: for the real owner this call is a disconnect,
      // and the repo access it would otherwise describe comes from ownership.
      await db
        ?.update(users)
        .set({
          githubUsername: null,
          updatedAt: new Date(),
        })
        .where(eq(users.id, userId));
      return {
        status: "skipped",
        reason: "delivery_repo_owner",
        githubUsername: user.githubUsername,
      };
    }

    /*
     * Aim the removal at the verified login when there is one. It is also the
     * current login after a GitHub rename, which the stored column would miss.
     */
    const targetUsername = identity.login ?? user.githubUsername;

    // Check if user has active deployments or critical operations
    const hasActiveDeployments = await checkActiveDeployments(targetUsername);
    if (hasActiveDeployments) {
      throw new Error("Cannot revoke access while user has active deployments");
    }

    logger.info("Removing user as collaborator", {
      owner: siteConfig.deliveryRepo.owner,
      repo: siteConfig.deliveryRepo.name,
      username: targetUsername,
    });

    let canceledInvitation = false;

    try {
      // First, check for and cancel any pending invitations
      try {
        const invitationsResponse = await octokit?.rest.repos.listInvitations({
          owner: siteConfig.deliveryRepo.owner,
          repo: siteConfig.deliveryRepo.name,
        });

        const pendingInvitation = invitationsResponse?.data?.find(
          (inv) => inv.invitee?.login?.toLowerCase() === targetUsername.toLowerCase()
        );

        if (pendingInvitation) {
          logger.info("Found pending invitation, canceling it", {
            invitationId: pendingInvitation.id,
            username: targetUsername,
          });

          await octokit?.rest.repos.deleteInvitation({
            owner: siteConfig.deliveryRepo.owner,
            repo: siteConfig.deliveryRepo.name,
            invitation_id: pendingInvitation.id,
          });

          canceledInvitation = true;

          logger.info("Successfully canceled pending invitation", {
            invitationId: pendingInvitation.id,
            username: targetUsername,
          });
        }
      } catch (invError) {
        logger.warn("Error checking/canceling invitations", {
          error: invError instanceof Error ? invError.message : "Unknown error",
          username: targetUsername,
        });
        // Continue with removing collaborator even if invitation check fails
      }

      // Remove user as collaborator using admin token (for users who accepted)
      const response = await octokit?.rest.repos.removeCollaborator({
        owner: siteConfig.deliveryRepo.owner,
        repo: siteConfig.deliveryRepo.name,
        username: targetUsername,
      });

      // 204 = success, 404 = user was not a collaborator (might have been just invited)
      if (response?.status !== 204 && response?.status !== 404) {
        throw new Error(`Failed to remove collaborator: ${response?.status}`);
      }

      const removedCollaborator = response?.status === 204;

      logger.info("Successfully removed user as collaborator", {
        status: response?.status,
        username: targetUsername,
        removedCollaborator,
      });

      // If this is a stub (pending invite) record, delete it; otherwise just clear the username
      if (user.email === pendingCollaboratorEmail(user.githubUsername)) {
        await db?.delete(users).where(eq(users.id, userId));
        logger.info("Deleted stub collaborator record", {
          userId,
          githubUsername: user.githubUsername,
        });
      } else {
        await db
          ?.update(users)
          .set({ githubUsername: null, updatedAt: new Date() })
          .where(eq(users.id, userId));
      }

      logger.info("Successfully revoked GitHub access", {
        userId,
        githubUsername: targetUsername,
        removedCollaborator,
        canceledInvitation,
      });

      return {
        status: "revoked",
        githubUsername: targetUsername,
        removedCollaborator,
        canceledInvitation,
      };
    } catch (removeError) {
      logger.error("Failed to remove GitHub collaborator", {
        error: removeError instanceof Error ? removeError.message : "Unknown error",
        username: targetUsername,
      });
      throw removeError;
    }
  } catch (error) {
    logger.error("Failed to revoke GitHub access", {
      userId,
      error: error instanceof Error ? error.message : "Unknown error",
    });
    throw error;
  }
}

/**
 * Checks if a GitHub user has any active deployments or critical operations
 */
async function checkActiveDeployments(githubUsername: string): Promise<boolean> {
  if (!isGitHubServiceEnabled()) {
    logger.debug("GitHub Service disabled, skipping checkActiveDeployments.");
    return true; // Assume no active deployments if service is off
  }

  if (!env?.GITHUB_ACCESS_TOKEN) {
    logger.warn("GITHUB_ACCESS_TOKEN is not set in the environment.");
    return false;
  }

  try {
    const octokit = new Octokit({
      auth: env.GITHUB_ACCESS_TOKEN,
    });

    // Check deployments
    const { data: deployments } = await octokit.rest.repos.listDeployments({
      owner: siteConfig.deliveryRepo.owner,
      repo: siteConfig.deliveryRepo.name,
      per_page: 100,
    });

    const activeDeployments = deployments.filter(
      (deployment: any) => deployment.creator?.login === githubUsername
    );

    return activeDeployments.length > 0;
  } catch (error) {
    logger.error("Failed to check active deployments", {
      githubUsername,
      error: error instanceof Error ? error.message : "Unknown error",
    });
    return false;
  }
}

/**
 * Get OAuth token scopes
 */
async function _getTokenScopes(token: string): Promise<string[]> {
  if (!isGitHubServiceEnabled()) {
    logger.debug("GitHub Service disabled, skipping getTokenScopes.");
    return [];
  }
  try {
    // Temporarily create an octokit instance for this check if needed,
    // or rely on the main octokit instance if it's guaranteed to be valid here.
    const tempOctokit = new Octokit({ auth: token });
    const response = await tempOctokit.request("GET /");
    return response.headers["x-oauth-scopes"]?.split(", ") ?? [];
  } catch (error) {
    logger.error("Error getting token scopes", { error });
    return [];
  }
}

/**
 * Check if a GitHub username exists
 */
export async function checkGitHubUsername(username: string): Promise<boolean> {
  if (!isGitHubServiceEnabled()) {
    logger.debug("GitHub Service disabled, skipping checkGitHubUsername.");
    return true; // Or false? Depending on desired behavior when disabled.
  }
  logger.info("Checking if GitHub username exists", { username });

  try {
    await octokit?.rest.users.getByUsername({
      username,
    });
    logger.info("GitHub username exists", { username });
    return true;
  } catch (error) {
    logger.error("Error checking GitHub username", {
      error,
      username,
      errorMessage: error instanceof Error ? error.message : "Unknown error",
    });
    return false;
  }
}

// Cache the star count for 5 minutes to avoid hitting GitHub's rate limits
// Stars are a marketing number, so this one defaults to the PUBLIC repo. A
// private repo's star count is 0 to everyone who is not a collaborator.
export const getRepoStars = cache(
  async ({
    owner = siteConfig.repo.owner,
    repo = siteConfig.repo.name,
  }: {
    owner?: string;
    repo?: string;
  } = {}) => {
    if (!isGitHubServiceEnabled()) {
      logger.debug("GitHub Service disabled, skipping getRepoStars.");
      return 0;
    }
    try {
      const response = await getRepo(owner, repo);
      return response?.stargazers_count ?? 0;
    } catch (error) {
      logger.warn("Error fetching GitHub stars:", error);
      return 0;
    }
  }
);

/**
 * Verify and store a GitHub username for a user
 * This is a simplified version that just verifies the username exists and stores it
 *
 * **Unused, and do not wire it up again as it stands (LAC-5745).** Its only
 * caller was `connectGitHub()`, deleted because of the hole described below.
 * It survives only because this file ships as a registry `lib`, so removing an
 * export is a breaking change for anyone who installed the `github-connect`
 * block; that removal is tracked separately rather than done here.
 *
 * The hazard is the signature. `userId` says who is *entitled* and `username`
 * says who receives the grant, and nothing checks that they are the same
 * person: `checkGitHubUsername` proves only that the login exists on GitHub.
 * Call this with an attacker-chosen `username` and a paying `userId` and you
 * invite an arbitrary account onto the private delivery repo, which is exactly
 * the bug that killed `connectGitHub`. A caller that needs this behaviour must
 * pass a login proven by OAuth, the way the `signIn` callback does.
 */
export async function verifyAndStoreGitHubUsername(
  userId: string,
  username: string
): Promise<boolean> {
  if (!isGitHubServiceEnabled()) {
    logger.warn("GitHub Service disabled, skipping verifyAndStoreGitHubUsername.");
    return false; // Cannot verify or store if service is disabled
  }
  logger.info("Verifying and storing GitHub username", { userId, username });

  try {
    // First verify the username exists on GitHub
    const exists = await checkGitHubUsername(username);
    if (!exists) {
      logger.error("GitHub username does not exist", { username });
      throw new Error("GitHub username does not exist");
    }

    // Update the user record with the GitHub username.
    //
    // Before the grant, and unconditionally. The column is profile data, it is
    // what a later grant reads once the user actually buys, and the grant below
    // is refused for a user with no entitlement (LAC-5036).
    await db
      ?.update(users)
      .set({
        githubUsername: username,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));

    await grantGitHubAccess({
      githubUsername: username,
      authority: { kind: "entitled-user", userId },
    });

    logger.info("Successfully stored GitHub username", { userId, username });
    return true;
  } catch (error) {
    logger.error("Error verifying and storing GitHub username", {
      error,
      userId,
      username,
      errorMessage: error instanceof Error ? error.message : "Unknown error",
    });
    throw error;
  }
}

/**
 * Gets detailed information about repository collaborators
 */
export async function getCollaboratorDetails(username: string): Promise<GitHubProfile | null> {
  if (!isGitHubServiceEnabled()) {
    logger.debug("GitHub Service disabled, skipping getCollaboratorDetails.");
    return null;
  }
  if (!username) {
    logger.warn("getCollaboratorDetails called with empty username");
    return null;
  }

  try {
    // Get collaborator permission level
    const collaboratorResponse = await octokit?.rest.repos.getCollaboratorPermissionLevel({
      owner: siteConfig.deliveryRepo.owner,
      repo: siteConfig.deliveryRepo.name,
      username,
    });
    const collaborator = collaboratorResponse?.data;

    // Get user profile information
    const profileResponse = await octokit?.rest.users.getByUsername({
      username,
    });
    const profile = profileResponse?.data;

    if (!profile || !collaborator?.permission) {
      return null;
    }

    return {
      login: profile.login,
      avatar_url: profile.avatar_url,
      html_url: profile.html_url,
      name: profile.name ?? profile.login,
      bio: profile.bio ?? "",
      company: profile.company,
      blog: profile.blog ?? "",
      location: profile.location,
      email: profile.email,
      public_repos: profile.public_repos,
      followers: profile.followers,
      following: profile.following,
      permission: collaborator.permission,
    };
  } catch (error) {
    logger.error("Error fetching collaborator details:", error);
    return null;
  }
}
