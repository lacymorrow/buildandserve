import { eq } from "drizzle-orm";
import type { NextAuthConfig } from "next-auth";
import { routes } from "@/config/routes";
import { SEARCH_PARAM_KEYS } from "@/config/search-param-keys";
import { logger } from "@/lib/logger";
import { providers } from "@/server/auth-js/auth-providers.config";
import { guardResendSignIn } from "@/server/auth-js/magic-link-guard";
import { db } from "@/server/db";
import { users } from "@/server/db/schema";
import { isAdmin } from "@/server/services/admin-service";
import {
  grantGitHubAccess,
  isGitHubCredentialRejected,
  pendingCollaboratorEmail,
} from "@/server/services/github/github-service";
import { findUserByEmail, findUsersByEmail } from "@/server/services/user-identity";
import { userService } from "@/server/services/user-service";
import type { User } from "@/types/user";

/**
 * Options for NextAuth.js used to configure adapters, providers, callbacks, etc.
 *
 * @see https://next-auth.js.org/configuration/options
 */
/**
 * Whether the OAuth provider asserts that it verified this email address.
 *
 * `allowDangerousEmailAccountLinking` is enabled on every provider so one
 * person can sign in with Google today and GitHub tomorrow. The danger in the
 * name is real: without this check, anyone who can get a provider to issue a
 * token for an address they do not own is handed the existing account using
 * it. Providers spell the claim differently, so normalise here and refuse to
 * link when none of them says yes.
 */
const providerAssertsVerifiedEmail = (
  provider: string | undefined,
  profile: Record<string, unknown> | undefined
): boolean => {
  if (!profile) return false;

  // Google and most OIDC providers.
  if (profile.email_verified === true || profile.email_verified === "true") return true;
  // Discord reports it on the user object.
  if (provider === "discord" && profile.verified === true) return true;
  // GitHub only exposes the primary email here, and only once it is verified.
  if (provider === "github" && typeof profile.email === "string") return true;

  return false;
};

export const authOptions: NextAuthConfig = {
  debug: process.env.DEBUG_AUTH === "true",
  providers,
  pages: {
    error: routes.auth.error,
    signIn: routes.auth.signIn,
    signOut: routes.auth.signOut,
  },
  session: {
    strategy: "jwt",
    maxAge: 30 * 24 * 60 * 60, // 30 days
    updateAge: 24 * 60 * 60, // 24 hours
  },
  // cookies: {
  // 	sessionToken: {
  // 		name:
  // 			process.env.NODE_ENV === "production"
  // 				? "__Secure-next-auth.session-token"
  // 				: "next-auth.session-token",
  // 		options: {
  // 			httpOnly: true,
  // 			sameSite: "lax",
  // 			path: "/",
  // 			secure: process.env.NODE_ENV === "production",
  // 		},
  // 	},
  // },
  callbacks: {
    async signIn({ user, account, profile, email }) {
      if (!user.id) return false;

      // Handle guest user sign-in
      if (account?.provider === "guest") {
        return true; // Always allow guest sign-in
      }

      // Magic link (Resend): Auth.js runs this callback before sendVerificationRequest,
      // so refusing here blocks the email send. Enforces the AUTH_ALLOWED_EMAILS
      // allowlist and per-address/per-IP rate limits.
      if (account?.provider === "resend") {
        const allowed = await guardResendSignIn({
          email: user.email,
          isVerificationRequest: email?.verificationRequest === true,
        });
        if (!allowed) return false;
      }

      /*
       * Account linking gate. allowDangerousEmailAccountLinking lets a new
       * provider attach itself to whatever account already owns this email.
       * Only allow that when the provider says it verified the address. A
       * first-time sign-up links to nothing, so there is nothing to steal.
       */
      if (account && account.provider !== "credentials" && user.email) {
        /*
         * Every row, not the first one. `shipkit_user.email` has no unique
         * index on production, so an unordered `findFirst` here returned one
         * of several possible owners and the `existing.id !== user.id`
         * comparison below came out differently depending on which (LAC-5087).
         * The question is whether *any* account other than this one already
         * holds the address.
         */
        const existingOwners = await findUsersByEmail(user.email);
        const ownedByAnotherAccount = existingOwners.some((owner) => owner.id !== user.id);

        if (ownedByAnotherAccount && !providerAssertsVerifiedEmail(account.provider, profile)) {
          logger.warn("Refused to link OAuth account: provider did not verify the email", {
            provider: account.provider,
            email: user.email,
          });
          return false;
        }
      }

      // Handle GitHub OAuth connection
      if (account?.provider === "github" && account.access_token) {
        // Extract GitHub username from profile
        const githubProfile = profile as { login?: string } | undefined;
        let githubUsername = githubProfile?.login;

        logger.info("GitHub OAuth signIn callback", {
          profileUserId: user.id,
          userEmail: user.email,
          githubUsername,
        });

        // If profile doesn't have login, fetch it from GitHub API using the access token
        // This ensures we always have a username when we have an access token
        if (!githubUsername && account.access_token) {
          try {
            const response = await fetch("https://api.github.com/user", {
              headers: {
                Authorization: `Bearer ${account.access_token}`,
                Accept: "application/vnd.github.v3+json",
              },
            });

            if (response.ok) {
              const apiProfile = (await response.json()) as { login?: string };
              githubUsername = apiProfile.login;
              logger.info("Fetched GitHub username from API (missing from profile)", {
                userEmail: user.email,
                githubUsername,
              });
            }
          } catch (fetchError) {
            logger.error("Failed to fetch GitHub username from API", {
              userEmail: user.email,
              error: fetchError instanceof Error ? fetchError.message : "Unknown error",
            });
          }
        }

        if (githubUsername && user.email) {
          try {
            // When linking accounts, user.id is the GitHub profile ID, not the database user ID
            // We need to find the existing user by email to update the correct record
            // Ordered, and lowercased. This was an unordered `findFirst` on
            // the raw address, so it both missed rows stored lowercase and
            // picked arbitrarily among duplicates. Its answer is the row the
            // GitHub username gets written to (LAC-5087).
            const existingUser = await findUserByEmail(user.email);

            const targetUserId = existingUser?.id ?? user.id;

            logger.info("Updating GitHub username for user", {
              targetUserId,
              existingUserId: existingUser?.id,
              profileUserId: user.id,
              githubUsername,
            });

            // Update the user record with GitHub profile data
            await db
              ?.update(users)
              .set({
                githubUsername,
                name: user.name ?? githubUsername,
                image: user.image ?? undefined,
                updatedAt: new Date(),
              })
              .where(eq(users.id, targetUserId));

            logger.info("Stored GitHub username from OAuth profile", {
              userId: targetUserId,
              githubUsername,
            });

            // Delete any pending stub record created when the collaborator was manually invited
            try {
              await db
                ?.delete(users)
                .where(eq(users.email, pendingCollaboratorEmail(githubUsername)));
            } catch (stubError) {
              logger.warn("Failed to clean up pending collaborator stub", {
                githubUsername,
                error: stubError instanceof Error ? stubError.message : "Unknown error",
              });
            }

            /*
             * Grant repository access.
             *
             * `entitled-user`, not an unconditional grant. GitHub is a full
             * sign-in provider here, not a link-only one, so this callback runs
             * for any GitHub account that clicks "Sign in with GitHub"; granting
             * on arrival handed every free account read access to the private
             * repo (LAC-5049). The service verifies the purchase.
             */
            try {
              await grantGitHubAccess({
                githubUsername,
                authority: { kind: "entitled-user", userId: targetUserId },
              });
              logger.info("Granted GitHub repository access", {
                userId: targetUserId,
                githubUsername,
              });
            } catch (grantError) {
              const credentialRejected = isGitHubCredentialRejected(grantError);
              logger.error("Failed to grant GitHub repository access", {
                userId: targetUserId,
                githubUsername,
                // credential_rejected means GITHUB_ACCESS_TOKEN is dead and no
                // buyer can be granted access until it is rotated. Blocking
                // sign-in on it would be worse than letting them in, so the
                // download page reports the real state instead (LAC-5194).
                reason: credentialRejected ? "credential_rejected" : "grant_failed",
                error: grantError instanceof Error ? grantError.message : "Unknown error",
              });
              if (credentialRejected) {
                logger.error(
                  "GITHUB_ACCESS_TOKEN was rejected by GitHub; repository access grants are failing for every user until it is rotated"
                );
              }
              // Don't fail sign-in if repo access fails
            }
          } catch (error) {
            logger.error("Failed to store GitHub username from OAuth", {
              userEmail: user.email,
              githubUsername,
              error: error instanceof Error ? error.message : "Unknown error",
            });
            // Don't fail sign-in if this fails
          }
        } else {
          // Log warning if we have an access token but couldn't get a username
          // This creates a data inconsistency where getGitHubConnectionStatus() would show inconsistent state
          logger.warn(
            "GitHub OAuth connected but no username available - data inconsistency possible",
            {
              userEmail: user.email,
              hasAccessToken: !!account.access_token,
              profileLogin: githubProfile?.login,
            }
          );
        }

        return true;
      }

      // Special handling for credentials provider
      // This ensures the user exists in both databases and handles session creation properly
      if (account?.provider === "credentials") {
        // The user should already exist in both databases from validateCredentials
        // Just return true to allow sign in
        return true;
      }

      // For OAuth providers, use profile data to ensure user exists and is up to date
      // This handles cases where a user was created through OAuth but profile info changed
      if (account?.provider && profile) {
        try {
          await userService.ensureUserExists({
            id: user.id,
            email: user.email!,
            name: profile.name ?? user.name, // Use profile name if available
            image: profile.image ?? profile.picture ?? user.image, // Use profile image if available
          });
        } catch (error) {
          console.error("Error ensuring user exists in Shipkit database:", error);
          // Don't fail the sign-in if this fails, just log the error
        }
      } else {
        // Fallback for non-OAuth providers
        try {
          await userService.ensureUserExists({
            id: user.id,
            email: user.email!,
            name: user.name,
            image: user.image,
          });
        } catch (error) {
          console.error("Error ensuring user exists in Shipkit database:", error);
          // Don't fail the sign-in if this fails, just log the error
        }
      }

      // Log the sign in activity
      return true;
    },
    // eslint-disable-next-line @typescript-eslint/require-await -- NextAuth callback signature requires async
    async redirect({ url, baseUrl }) {
      // Handle the nextUrl parameter for redirects
      const redirectUrl = new URL(url, baseUrl);
      const nextUrl = redirectUrl.searchParams.get(SEARCH_PARAM_KEYS.nextUrl);

      if (nextUrl) {
        // Ensure it's a relative URL for security
        if (nextUrl.startsWith("/")) {
          return `${baseUrl}${nextUrl}`;
        }
      }

      // Default redirect
      if (url.startsWith("/")) return `${baseUrl}${url}`;
      if (new URL(url).origin === baseUrl) return url;
      return baseUrl;
    },
    async jwt({ token, user, account, trigger, session }) {
      // Save user data to the token
      if (user) {
        token.id = user.id;
        token.name = user.name;
        token.email = user.email;

        /*
         * Admin status is deliberately not written to the token (LAC-5096).
         * Auth.js only passes `user` at sign-in, so anything computed here is
         * a snapshot taken then, and the session `maxAge` is 30 days: a claim
         * cached here outlived a revoked grant by up to a month and missed a
         * new one entirely. The `session` callback resolves it per request
         * instead.
         */

        // Ensure avatar and other optional properties are persisted on JWT sessions
        const typedUser = user as User;
        if ("image" in typedUser) token.image = typedUser.image;
        if ("role" in typedUser) token.role = typedUser.role;
        // Store dates in JWT as ISO strings to avoid Date type mismatch after serialization
        if ("createdAt" in typedUser)
          token.createdAt = typedUser.createdAt
            ? new Date(typedUser.createdAt).toISOString()
            : undefined;
        if ("updatedAt" in typedUser)
          token.updatedAt = typedUser.updatedAt
            ? new Date(typedUser.updatedAt).toISOString()
            : undefined;

        // Mark as guest user if the account provider is guest
        if (account?.provider === "guest") {
          token.isGuest = true;
        }

        // Safely access optional properties
        if ("bio" in typedUser) token.bio = typedUser.bio;
        if ("githubUsername" in typedUser) token.githubUsername = typedUser.githubUsername;
        if ("theme" in typedUser) token.theme = typedUser.theme;
        if ("emailVerified" in typedUser)
          token.emailVerified = typedUser.emailVerified
            ? new Date(typedUser.emailVerified).toISOString()
            : null;
        if ("vercelConnectionAttemptedAt" in typedUser)
          token.vercelConnectionAttemptedAt = typedUser.vercelConnectionAttemptedAt
            ? new Date(typedUser.vercelConnectionAttemptedAt).toISOString()
            : null;

        // Store Payload CMS token if available (not for guest users)
        if (
          "payloadToken" in typedUser &&
          typeof typedUser.payloadToken === "string" &&
          !token.isGuest
        ) {
          token.payloadToken = typedUser.payloadToken;
        }
      }

      // Save GitHub access token when signing in with GitHub
      if (account?.provider === "github" && account.access_token && user?.email) {
        token.githubAccessToken = account.access_token;

        // Fetch the updated user from database by email (user.id may be GitHub profile ID, not DB ID)
        // The signIn callback already stored the username, so we just need to retrieve it
        try {
          // Same fix as the signIn callback above: ordered and lowercased,
          // because this row's id is what the metadata write below targets
          // (LAC-5087).
          const updatedUser = await findUserByEmail(user.email);

          if (updatedUser?.githubUsername) {
            token.githubUsername = updatedUser.githubUsername;
            logger.info("Retrieved GitHub username for JWT token", {
              dbUserId: updatedUser.id,
              githubUsername: updatedUser.githubUsername,
            });
          }

          // Update metadata with GitHub provider info (access token for API calls)
          if (updatedUser?.id) {
            const currentMetadata = updatedUser.metadata ? JSON.parse(updatedUser.metadata) : {};
            const newMetadata = {
              ...currentMetadata,
              providers: {
                ...currentMetadata.providers,
                github: {
                  id: account.providerAccountId,
                  accessToken: account.access_token,
                },
              },
            };

            await db
              ?.update(users)
              .set({
                metadata: JSON.stringify(newMetadata),
                updatedAt: new Date(),
              })
              .where(eq(users.id, updatedUser.id));
          }
        } catch (error) {
          logger.error("Error fetching updated user for JWT", {
            userEmail: user.email,
            error: error instanceof Error ? error.message : "Unknown error",
          });
        }
      }

      /*
       * `session` here is the raw body of a client `POST /api/auth/session`,
       * so nothing in it is trustworthy. `githubUsername` and `accounts` used
       * to be copied straight into the token from it, which let a user forge a
       * linked GitHub account and an arbitrary username, and
       * `connectGitHub()` then invited that username to the private repo
       * (LAC-5034). Both fields are read back from the database in the
       * `session` callback below instead; connecting or disconnecting GitHub
       * still shows up on the next session read.
       */

      // Handle Payload token updates in session
      if (session?.payloadToken && typeof session.payloadToken === "string") {
        token.payloadToken = session.payloadToken;
      }

      // Handle updates
      /*
       * INVARIANT: this allowlist must never grow to include `email`, `id` or
       * `role`. The `session` argument here is raw client JSON from a
       * `useSession().update()` call, not server state. The session callback
       * resolves admin status by looking up `session.user.email` (LAC-5096),
       * so letting a client write `token.email` would let it ask for someone
       * else's admin status. Keep identity fields out; profile fields are fine.
       */
      if (trigger === "update" && session) {
        if (session.theme) token.theme = session.theme;
        if (session.name) token.name = session.name;
        if (session.bio) token.bio = session.bio;
        if (session.payloadToken && typeof session.payloadToken === "string")
          token.payloadToken = session.payloadToken;
        if (session.vercelConnectionAttemptedAt)
          token.vercelConnectionAttemptedAt = new Date(
            session.vercelConnectionAttemptedAt
          ).toISOString();
      }
      return token;
    },
    async session({ session, token, user }) {
      // Map from JWT token when present (JWT strategy)
      if (token?.id) {
        session.user.id = token.id as string;
        session.user.name = token.name as string | null;
        session.user.email = token.email ?? "";
        // Normalize dates coming from JWT (which serializes Dates to ISO strings)
        session.user.emailVerified = token.emailVerified
          ? new Date(token.emailVerified as unknown as string | number | Date)
          : null;
        session.user.image = (token.image as string | null) ?? session.user.image ?? null;
        session.user.role = token.role as import("@/types/user").UserRole;
        session.user.theme = token.theme as "light" | "dark" | "system" | undefined;
        session.user.bio = token.bio as string | null;
        session.user.githubUsername = token.githubUsername as string | null;
        session.user.vercelConnectionAttemptedAt = token.vercelConnectionAttemptedAt
          ? new Date(token.vercelConnectionAttemptedAt as unknown as string | number | Date)
          : null;
        session.user.createdAt = token.createdAt
          ? new Date(token.createdAt as unknown as string | number | Date)
          : undefined;
        session.user.updatedAt = token.updatedAt
          ? new Date(token.updatedAt as unknown as string | number | Date)
          : undefined;
        session.user.metadata = token.metadata as string | null;
        session.user.isGuest = token.isGuest as boolean | undefined;
        // `isAdmin` and `accounts` are deliberately not read off the token:
        // both are resolved below.
        if (token.payloadToken && typeof token.payloadToken === "string" && !token.isGuest) {
          session.user.payloadToken = token.payloadToken;
        }
      }

      // When using database session strategy, populate from the database user
      if (!token?.id && user) {
        const typedUser = user as User;
        session.user.id = typedUser.id;
        session.user.name = typedUser.name;
        session.user.email = typedUser.email ?? "";
        session.user.emailVerified = typedUser.emailVerified ?? null;
        session.user.image = typedUser.image ?? null;
        session.user.role = typedUser.role ?? session.user.role;
        session.user.theme = typedUser.theme ?? session.user.theme;
        session.user.bio = typedUser.bio ?? session.user.bio;
        session.user.githubUsername = typedUser.githubUsername ?? session.user.githubUsername;
        session.user.createdAt = typedUser.createdAt ?? session.user.createdAt;
        session.user.updatedAt = typedUser.updatedAt ?? session.user.updatedAt;
        // Admin status and accounts are resolved below, for both strategies.
      }

      /*
       * Admin status is resolved here, on every session read, rather than read
       * off the token (LAC-5096). `admin-service.isAdmin()` is the single
       * source of truth and every real gate already calls it per request
       * ((admin)/layout.tsx, the admin server actions, the admin and download
       * routes); only the Admin entry in the user menu read the token copy, so
       * a user who lost admin kept a menu entry that bounced them home, and a
       * user who gained it saw nothing until the next sign-in.
       *
       * Guests have no row and can never be admins, so they skip the lookup,
       * as does a session with no email to look up. A failure answers false:
       * hiding an entry is better than breaking every session read, and better
       * than showing an entry on an error.
       */
      session.user.isAdmin = false;
      if (session.user.email && !session.user.isGuest) {
        try {
          session.user.isAdmin = await isAdmin({
            email: session.user.email,
            userId: session.user.id,
          });
        } catch (error) {
          logger.error("Could not resolve admin status for session", {
            userId: session.user.id,
            error: error instanceof Error ? error.message : "Unknown error",
          });
        }
      }

      /*
       * The GitHub username and the linked accounts are read from the
       * database, not from the token, so that connecting or disconnecting a
       * provider shows up on the next request and so that neither can be
       * forged through the client-supplied `update()` payload (LAC-5034).
       * Keyed off `session.user.id` rather than the `user` argument: Auth.js
       * only passes `user` under the database strategy, and a
       * credentials-enabled deployment now runs on jwt (see
       * `resolveSessionStrategy`). Guests have no database row to look up.
       */
      if (session.user.id && !session.user.isGuest) {
        try {
          const userId = session.user.id;
          const record = await db?.query.users.findFirst({
            where: eq(users.id, userId),
            columns: { githubUsername: true },
            with: {
              accounts: {
                columns: {
                  provider: true,
                  providerAccountId: true,
                },
              },
            },
          });

          // No row (or no database at all) leaves whatever sign-in put on the
          // token; there is no client-supplied value left to prefer.
          if (record) {
            session.user.githubUsername = record.githubUsername;
            session.user.accounts = record.accounts;
          }
        } catch (error) {
          console.error("Error fetching user accounts:", error);
        }
      }

      return session;
    },
  },
} satisfies NextAuthConfig;
