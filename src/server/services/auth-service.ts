import crypto from "node:crypto";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { routes } from "@/config/routes";
import { SEARCH_PARAM_KEYS } from "@/config/search-param-keys";
import { STATUS_CODES } from "@/config/status-codes";
// This service can be imported by Node scripts; avoid importing "server-only" here
import { env } from "@/env";
import { logger } from "@/lib/logger";
import { getPayloadClient } from "@/lib/payload/payload";
import { signInSchema } from "@/lib/schemas/auth";
import { signIn, signOut } from "@/server/auth";
import { db } from "@/server/db";
import { users } from "@/server/db/schema";
import { findUserByEmail, findUsersByEmail } from "@/server/services/user-identity";
import { userService } from "@/server/services/user-service";
import type { User, UserRole } from "@/types/user";

// Define a simplified type for Payload User to avoid import issues
interface PayloadUser {
  id: string | number;
  email: string;
  [key: string]: unknown;
}

interface AuthOptions {
  redirectTo?: string;
  redirect?: boolean;
  protect?: boolean;
  role?: UserRole;
  nextUrl?: string;
  errorCode?: string;
  email?: string;
}

/**
 * The single response text for a password reset request, used for both the
 * "account exists" and "account does not exist" branches. Keeping one constant
 * is what guarantees the two are identical: a wording change on one branch
 * alone would re-open the enumeration oracle (LAC-4776).
 */
const PASSWORD_RESET_SENT_MESSAGE = "Password reset email sent if account exists";

// Constants for password hashing
const SALT_LENGTH = 32;
const KEY_LENGTH = 64;
const SCRYPT_OPTIONS = {
  N: 16384, // CPU/memory cost parameter
  r: 8, // Block size parameter
  p: 1, // Parallelization parameter
} as const;

// Promisify scrypt
const scrypt = promisify<string | Buffer, Buffer, number, crypto.ScryptOptions, Buffer>(
  crypto.scrypt
);

/**
 * Hash a password using scrypt
 * @param password The plain text password to hash
 * @returns A string containing the salt and hash, separated by a colon
 */
async function _hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(SALT_LENGTH);
  const derivedKey = await scrypt(password, salt, KEY_LENGTH, SCRYPT_OPTIONS);
  return `${salt.toString("hex")}:${derivedKey.toString("hex")}`;
}

/**
 * Verify a password against a hash
 * @param password The plain text password to verify
 * @param hash The hash to verify against (in format salt:hash)
 * @returns True if the password matches, false otherwise
 */
async function _verifyPassword(password: string, storedHash: string): Promise<boolean> {
  try {
    const parts = storedHash.split(":");
    if (parts.length !== 2) return false;

    // Explicitly type the parts to ensure they are strings
    const saltHex: string = parts[0] ?? "";
    const hashHex: string = parts[1] ?? "";

    // Create buffers from the hex strings
    const salt = Buffer.from(saltHex, "hex");
    const hash = Buffer.from(hashHex, "hex");

    const derivedKey = await scrypt(password, salt, KEY_LENGTH, SCRYPT_OPTIONS);
    return crypto.timingSafeEqual(hash, derivedKey);
  } catch {
    return false;
  }
}

/**
 * Authentication service for handling user authentication and authorization
 *
 * This service ensures synchronization between Payload CMS and Shipkit databases
 * for user-related operations (create, update, delete).
 */
export const AuthService = {
  /**
   * Generate a consistent ID for use in both Payload CMS and Shipkit databases
   * @returns A UUID string
   */
  generateConsistentId(): string {
    return crypto.randomUUID();
  },

  /**
   * Ensure a user exists in both Payload CMS and Shipkit databases
   * @param userData User data to ensure exists in both databases
   * @returns The user object if successful
   */
  async ensureUserSynchronized(userData: {
    id: string;
    email: string;
    name?: string | null;
    image?: string | null;
  }): Promise<{ id: string; email: string }> {
    const { id, email, name, image } = userData;

    try {
      // Get Payload client
      const payload = await getPayloadClient();

      // Check if user exists in Payload CMS
      let payloadUser: PayloadUser | null = null;

      if (payload) {
        /*
         * Match on email first.
         *
         * This used to look only by id, and the id here is a `shipkit_user.id`
         * while Payload assigns its own. So an account that already existed in
         * Payload under a different id looked absent, and the create below then
         * tried to add a second Payload user for an address that already had
         * one. Payload rejects that, the whole call threw, and
         * `cleanupPartialUserCreation` deleted the Shipkit row on the way out
         * (LAC-5087).
         */
        try {
          const existingByEmail = await payload.find({
            collection: "users",
            where: { email: { equals: email } },
            limit: 1,
          });
          payloadUser = (existingByEmail?.docs?.[0] as unknown as PayloadUser) ?? null;
        } catch (error) {
          logger.debug(`Payload lookup by email failed for ${email}`, error);
        }

        if (!payloadUser) {
          try {
            payloadUser = (await payload.findByID({
              collection: "users",
              id,
            })) as unknown as PayloadUser;
          } catch (_error) {
            // User doesn't exist in Payload CMS
            logger.debug(`User ${id} not found in Payload CMS, will create`);
          }
        }
      } else {
        logger.debug("Payload CMS is not available, proceeding without it");
      }

      // Create user in Payload CMS if not exists
      if (!payloadUser && payload) {
        try {
          payloadUser = (await payload.create({
            collection: "users",
            data: {
              // For Payload, we need to handle both string and number IDs
              // Some Payload configurations might expect number IDs
              id: id as any, // Use type assertion to bypass type checking
              email,
              // Generate a random password that won't be used
              // User will need to use "forgot password" to set a real password
              password: crypto.randomBytes(16).toString("hex"),
              // Never an admin. The Payload row is a password store for
              // credentials sign-in; CMS access is granted separately.
              role: "user",
            },
          })) as unknown as PayloadUser;
          logger.info(`Created user ${id} in Payload CMS`);
        } catch (error) {
          logger.error(`Failed to create user ${id} in Payload CMS:`, error);
          throw new Error("Failed to create user in Payload CMS");
        }
      }

      // Ensure user exists in Shipkit database
      await userService.ensureUserExists({
        id,
        email,
        name: name ?? email,
        image,
      });
      // logger.info(`Ensured user ${id} exists in Shipkit database`);

      return { id, email };
    } catch (error) {
      logger.error("Error synchronizing user:", error);
      // Attempt cleanup if partial creation occurred
      await this.cleanupPartialUserCreation(id);
      throw error;
    }
  },

  /**
   * Clean up a partially created user if synchronization fails
   * @param userId The ID of the user to clean up
   */
  async cleanupPartialUserCreation(userId: string): Promise<void> {
    try {
      // Get Payload client
      const payload = await getPayloadClient();

      // Try to delete from Payload CMS
      if (payload) {
        try {
          await payload.delete({
            collection: "users",
            id: userId,
          });
          logger.debug(`Cleaned up user ${userId} from Payload CMS`);
        } catch (_error) {
          // Ignore if user doesn't exist
          logger.debug(`User ${userId} not found in Payload CMS during cleanup`);
        }
      }

      // Try to delete from Shipkit
      try {
        if (db) {
          await db.delete(users).where(eq(users.id, userId));
          // logger.info(`Cleaned up user ${userId} from Shipkit database`);
        }
      } catch (error) {
        // Ignore if user doesn't exist
        if (!(error instanceof Error && error.message.includes("Record to delete not found"))) {
          logger.warn(`Error cleaning up user ${userId} from Shipkit database:`, error);
        } else {
          logger.debug(`User ${userId} not found in Shipkit database during cleanup`);
        }
      }
    } catch (error) {
      logger.error(`Error during cleanup for user ${userId}:`, error);
    }
  },

  /**
   * Update a user in both Payload CMS and Shipkit databases
   * @param userId The ID of the user to update
   * @param userData The user data to update
   * @returns The updated user object
   */
  async updateUserSynchronized(
    userId: string,
    userData: {
      email?: string;
      name?: string;
      image?: string;
    }
  ): Promise<{ id: string; email?: string }> {
    try {
      // Update in Payload CMS
      const payloadUpdateData: Record<string, any> = {};
      if (userData.email) payloadUpdateData.email = userData.email;

      const payload = await getPayloadClient();
      if (Object.keys(payloadUpdateData).length > 0 && payload) {
        try {
          await payload.update({
            collection: "users",
            id: userId,
            data: payloadUpdateData,
          });
          // logger.info(`Updated user ${userId} in Payload CMS`);
        } catch (payloadError) {
          logger.warn("Failed to update user in Payload:", payloadError);
        }
      }

      // Update in Shipkit
      const shipkitUpdateData: Record<string, any> = {};
      if (userData.email) shipkitUpdateData.email = userData.email;
      if (userData.name) shipkitUpdateData.name = userData.name;
      if (userData.image) shipkitUpdateData.image = userData.image;

      if (Object.keys(shipkitUpdateData).length > 0 && db) {
        try {
          await db
            .update(users)
            .set({
              ...shipkitUpdateData,
              updatedAt: new Date(),
            })
            .where(eq(users.id, userId));
          // logger.info(`Updated user ${userId} in Shipkit database`);
        } catch (error) {
          logger.error(`Failed to update user ${userId} in Shipkit database:`, error);
          throw new Error("Failed to update user in Shipkit database");
        }
      }

      return { id: userId, email: userData.email };
    } catch (error) {
      logger.error(`Error updating user ${userId}:`, error);
      throw error;
    }
  },

  /**
   * Delete a user from both Payload CMS and Shipkit databases
   * @param userId The ID of the user to delete
   */
  async deleteUserSynchronized(userId: string): Promise<void> {
    try {
      // Delete from Payload CMS
      // This should cascade to Shipkit due to the relationship defined in payload.config.ts
      const payload = await getPayloadClient();
      if (payload) {
        try {
          await payload.delete({
            collection: "users",
            id: userId,
          });
          // logger.info(`Deleted user ${userId} from Payload CMS`);
        } catch (payloadError) {
          logger.warn("Failed to delete user from Payload:", payloadError);
        }
      }

      // Verify deletion from Shipkit
      // This should happen automatically due to CASCADE, but we check to be sure
      if (db) {
        const shipkitUser = await db.query.users.findFirst({
          where: eq(users.id, userId),
        });

        if (shipkitUser) {
          logger.warn(
            `User ${userId} still exists in Shipkit after Payload deletion, forcing delete`
          );
          await db.delete(users).where(eq(users.id, userId));
        }
      }

      // logger.info(`Successfully deleted user ${userId} from both databases`);
    } catch (error) {
      logger.error(`Error deleting user ${userId}:`, error);
      throw error;
    }
  },

  /**
   * Sign in with OAuth provider
   */
  async signInWithOAuth(providerId: string, options?: AuthOptions) {
    await signIn(
      providerId,
      {
        redirectTo: options?.redirectTo ?? routes.home,
        ...options,
      },
      providerId === "resend" && options?.email
        ? { email: options.email }
        : { prompt: "select_account" }
    );
    return { ok: true, message: STATUS_CODES.LOGIN.message };
  },

  /**
   * Sign in with email and password using Payload CMS
   */
  async signInWithCredentials({
    email,
    password,
    redirect = true,
    redirectTo = routes.home,
  }: {
    email: string;
    password: string;
    redirect?: boolean;
    redirectTo?: string;
  }) {
    try {
      // First validate the credentials against Payload CMS
      // This will throw an error if the credentials are invalid
      const user = await this.validateCredentials({ email, password });

      if (!user) {
        throw new Error(STATUS_CODES.CREDENTIALS.message);
      }

      // Use NextAuth's signIn method with credentials provider
      // This will call the authorize function in the credentials provider
      // which uses our validateCredentials method that connects to Payload CMS
      if (redirect) {
        // When redirect is true, NextAuth performs a redirect and interrupts execution.
        // We call and let it redirect; the return below is a fallback for environments
        // where redirect may not hard-stop execution (e.g., tests).
        await signIn("credentials", {
          email,
          password,
          redirect: true,
          redirectTo,
        });
        return { ok: true, url: redirectTo };
      }

      /*
       * Auth.js v5 returns the redirect target as a plain **string** here, not
       * an `{ ok, url, error }` object (`next-auth/lib/actions.js` ends with
       * `return redirectUrl`). The old code read `.ok` and `.url` off it, which
       * are both `undefined` on a string, so a successful sign-in silently lost
       * its destination and fell back to `routes.home`. LAC-5021.
       *
       * A refused sign-in does not arrive here as a value. `@auth/core` is
       * invoked with `raw` and without `X-Auth-Return-Redirect`, which is the
       * one branch that rethrows an `AuthError` instead of encoding it in a
       * redirect URL, so failures land in the catch below.
       */
      const destination = await signIn("credentials", {
        email,
        password,
        redirect: false,
        redirectTo,
      });

      return { ok: true, url: typeof destination === "string" ? destination : redirectTo };
    } catch (error) {
      // Only log unexpected errors; credential/auth errors are already logged at origin
      if (!(
        error instanceof Error &&
        (error.message === STATUS_CODES.CREDENTIALS.message ||
          error.message === STATUS_CODES.AUTH_ERROR.message)
      )) {
        logger.error("Error in signInWithCredentials:", error);
      }
      throw error;
    }
  },

  /**
   * Sign up with email and password using Payload CMS
   * This method ensures the user is created in both Payload CMS and Shipkit databases
   */
  async signUpWithCredentials({
    email,
    password,
    redirect = true,
    redirectTo = routes.home,
  }: {
    email: string;
    password: string;
    redirect?: boolean;
    redirectTo?: string;
  }) {
    try {
      const payload = await getPayloadClient();
      if (!payload) {
        logger.error("Payload CMS is not initialized");
        throw new Error("Authentication service unavailable");
      }

      // Check if user already exists in Payload CMS
      const existingUsers = await payload.find({
        collection: "users",
        where: {
          email: {
            equals: email,
          },
        },
      });

      if (existingUsers.docs.length > 0) {
        throw new Error("User already exists with this email");
      }

      /*
       * Payload is not the only place an account can already exist. The check
       * above only sees Payload's `users` collection. An address that signed
       * up through OAuth writes a `shipkit_user` row and no Payload row, so it
       * looked unused here. Registering against it then handed the registrant a
       * Payload password for somebody else's account: `validateCredentials`
       * reconciles on email, so the next sign-in resolved to the OAuth owner's
       * row. Payload's `auth: true` carries no `verify`, so nothing else stood
       * in the way (LAC-5087).
       *
       * Refuse instead. Adding a password to an existing account is an
       * authenticated operation and does not belong on the signup path.
       */
      const existingShipkitUser = await findUserByEmail(email);
      if (existingShipkitUser) {
        logger.warn("Refused credentials signup for an email that already has an account", {
          email,
          userId: existingShipkitUser.id,
        });
        throw new Error("User already exists with this email");
      }

      // Generate a consistent ID for both databases
      const userId = this.generateConsistentId();
      // logger.info(`Generated consistent ID ${userId} for new user`);

      // Create new user in Payload CMS with the consistent ID
      const newUser = await payload.create({
        collection: "users",
        data: {
          // For Payload, we need to handle both string and number IDs
          // Some Payload configurations might expect number IDs
          id: userId as any, // Use type assertion to bypass type checking
          email,
          password,
          // Never an admin. The Payload row is a password store for
          // credentials sign-in; CMS access is granted separately.
          role: "user",
        },
      });

      if (!newUser) {
        throw new Error("Failed to create Payload CMS user");
      }

      logger.debug(`Created user in Payload CMS with ID ${userId}`);

      // Create the user in the Shipkit database with the same ID
      await userService.ensureUserExists({
        id: userId, // Use the consistent ID
        email: newUser.email,
        name: newUser.email, // Use email as name initially
        image: null,
      });

      logger.debug(`Created user in Shipkit database with ID ${userId}`);

      // Sign in the user
      if (redirect) {
        // Redirecting flow: let NextAuth redirect and provide a fallback return
        await signIn("credentials", {
          email,
          password,
          redirect: true,
          redirectTo,
        });
        return { ok: true, user: newUser };
      }

      // Same two Auth.js v5 contracts as `signInWithCredentials` above: the
      // option is `redirectTo`, and a refusal throws rather than coming back
      // as a value. The caller only needs the user, not the destination.
      await signIn("credentials", {
        email,
        password,
        redirect: false,
        redirectTo,
      });

      return { ok: true, user: newUser };
    } catch (error) {
      logger.error("Sign up error:", error);
      // If we have a userId, attempt cleanup
      if (error instanceof Error && error.message.includes("ID")) {
        const match = /ID\s+(\S+)/.exec(error.message);
        if (match?.[1]) {
          // Use optional chaining
          await this.cleanupPartialUserCreation(match[1]);
        }
      }
      throw error;
    }
  },

  /**
   * Sign out the current user
   */
  async signOut(options?: AuthOptions) {
    await signOut({
      redirectTo: `${routes.home}?${SEARCH_PARAM_KEYS.statusCode}=${STATUS_CODES.LOGOUT.code}`,
      redirect: true,
      ...options,
    });

    return { ok: true, message: STATUS_CODES.LOGOUT.message };
  },

  /**
   * Update the NextAuth session with new data
   * This is useful for keeping the NextAuth session in sync with Payload CMS
   * @param options Options for updating the session
   * @returns The updated session
   */
  async updateSession({ userId, data }: { userId: string; data: Record<string, any> }) {
    try {
      // Import the update function from auth.ts
      const { update } = await import("@/server/auth");

      // Update the session with the new data
      const updatedSession = await update({
        user: {
          id: userId,
          ...data,
        },
      });

      logger.debug(`Updated session for user ${userId} with new data`);
      return updatedSession;
    } catch (error) {
      logger.error(`Error updating session for user ${userId}:`, error);
      throw error;
    }
  },

  /**
   * Initiate the forgot password process
   * @param email Email of the user who forgot their password
   * @returns Success object or throws an error
   */
  async forgotPassword(email: string): Promise<{ ok: true }> {
    try {
      // Validate email exists in Payload CMS first
      const payload = await getPayloadClient();
      if (!payload) {
        logger.error("Payload CMS is not initialized");
        throw new Error("Authentication service unavailable");
      }

      // Check if the user exists in Payload CMS
      const existingUsers = await payload.find({
        collection: "users",
        where: {
          email: {
            equals: email,
          },
        },
      });

      // Both branches below log at the same level and omit the address. A
      // differential log line is an existence oracle for anyone with log access,
      // and the address is unauthenticated, attacker-controlled input.
      if (existingUsers.docs.length === 0) {
        logger.debug("Password reset requested for an address with no account");
        // Return success even when the email doesn't exist to prevent email enumeration
        return { ok: true };
      }

      try {
        // Call Payload forgotPassword method
        await payload.forgotPassword({
          collection: "users",
          data: {
            email,
          },
        });

        logger.debug("Password reset email sent for an existing account");
      } catch (sendError) {
        // Only reachable once the account is known to exist, so reporting this
        // to the caller states existence outright. Swallow it and let the
        // server-side log carry the cause.
        logger.error("Failed to send password reset email", sendError);
      }

      return { ok: true };
    } catch (error) {
      // Anything still reaching here is email-independent (no Payload client, or
      // the lookup itself failed), so it reveals nothing about which accounts
      // exist and stays a real error.
      logger.error("Error in forgotPassword:", error);
      throw error;
    }
  },

  /**
   * Reset password using Payload CMS
   * @param token Reset password token
   * @param password New password
   * @returns Success object or throws an error
   */
  async resetPassword(token: string, password: string): Promise<{ ok: true }> {
    try {
      const payload = await getPayloadClient();
      if (!payload) {
        logger.error("Payload CMS is not initialized");
        throw new Error("Authentication service unavailable");
      }

      // Call Payload resetPassword method
      await payload.resetPassword({
        collection: "users",
        data: {
          token,
          password,
        },
        overrideAccess: true,
      });

      // logger.info("Password reset successful");
      return { ok: true };
    } catch (error) {
      logger.error("Error in resetPassword:", error);
      throw error;
    }
  },

  /**
   * Validate user credentials against Payload CMS
   * This method ensures the user exists in the Shipkit database after successful authentication
   */
  async validateCredentials(credentials: unknown) {
    try {
      // Log the credentials for debugging (excluding password)
      if (credentials && typeof credentials === "object") {
        logger.debug("Validating credentials:", {
          ...(credentials as Record<string, unknown>),
          password: "[REDACTED]",
        });
      } else {
        logger.debug("Invalid credentials format:", typeof credentials);
      }

      const parsedCredentials = signInSchema.safeParse(credentials);

      if (!parsedCredentials.success) {
        logger.error("Validation error:", parsedCredentials.error);
        throw new Error(STATUS_CODES.CREDENTIALS.message);
      }

      const { email, password } = parsedCredentials.data;

      // Use Payload CMS for authentication
      const payload = await getPayloadClient();
      if (!payload) {
        logger.error("Payload CMS is not initialized");
        throw new Error(STATUS_CODES.AUTH_ERROR.message);
      }

      try {
        // No existence pre-check here on purpose. `payload.login` already fails
        // for an unknown email, and short-circuiting ahead of it skipped the
        // password comparison entirely, which made "no such user" measurably
        // faster to answer than "wrong password".
        // `.catch` rather than a try/except block so the `collection: "users"`
        // generic still infers; annotating the result widens it to every
        // collection in the config.
        const result = await payload
          .login({
            collection: "users",
            data: {
              email,
              password,
            },
          })
          .catch((loginError: unknown) => {
            // The caller only ever sees the generic message, which is what
            // keeps this enumeration-safe. The real cause still has to reach
            // the logs: otherwise a dead database, a Payload init failure and a
            // genuinely wrong password are indistinguishable to whoever is on
            // call.
            logger.error("Credentials login failed", { email, error: loginError });
            throw new Error(STATUS_CODES.CREDENTIALS.message);
          });

        if (!result?.user) {
          logger.warn("Invalid password supplied for an existing account");
          throw new Error(STATUS_CODES.CREDENTIALS.message);
        }

        /*
         * Refuse an email that more than one Shipkit account answers to.
         *
         * Production has four such emails (LAC-5087), and there is nothing in
         * a Payload login that says which of the matching rows it should
         * authenticate as. Picking one would be picking at random, and the row
         * it picked would carry that account's payments, teams and files. Fail
         * closed until the duplicates are merged.
         *
         * Reported as a credentials error on purpose: "your email has two
         * rows" is not the caller's to act on and not worth leaking. The outer
         * catch re-throws that message unchanged, so the caller sees the same
         * generic failure as a wrong password. The detail is in the log above.
         */
        const matchingShipkitUsers = await findUsersByEmail(result.user.email);
        if (matchingShipkitUsers.length > 1) {
          logger.error("Refusing credentials sign-in: email matches more than one account", {
            email: result.user.email,
            rowCount: matchingShipkitUsers.length,
            userIds: matchingShipkitUsers.map((row) => row.id),
          });
          throw new Error(STATUS_CODES.CREDENTIALS.message);
        }

        /*
         * Reconcile against the Shipkit account before returning, and return
         * *its* id.
         *
         * `result.user.id` is Payload's id for this account, not a
         * `shipkit_user.id`. Handing it to NextAuth as `user.id` put a foreign
         * id into the JWT, the session, and every `isAdmin({ userId })` call,
         * and handing it to `ensureUserExists` as the id to insert under is how
         * production ended up with `shipkit_user` rows whose ids are the
         * literal strings "1" and "2": second rows for emails that already had
         * an account (LAC-5087).
         *
         * `ensureUserExists` matches on email and returns the canonical row, so
         * taking its id both keeps the session pointed at a real Shipkit
         * account and stops a duplicate from being minted the next time someone
         * signs in with credentials against an address that already has an
         * OAuth account.
         *
         * This runs after a successful authentication, so a failure here is an
         * infrastructure fault, not a bad credential -- it falls through to
         * AUTH_ERROR below rather than being reported as an invalid password.
         */
        /*
         * No `name` and no `image` on purpose, which is a change in behaviour
         * even though the argument list is shorter.
         *
         * Payload has no profile fields here, so the only values this call site
         * could pass are the email address and `null`. `ensureUserExists`
         * treats a defined value as an assertion and writes it, so passing
         * them would rewrite `users.name` to the email string and clear
         * `users.image` on every credentials sign-in, wiping any display name
         * set at /settings/profile and any avatar inherited from an OAuth
         * account on the same row.
         *
         * It did not do that before this branch only because the update was
         * keyed on `authUser.id` and so matched no row; fixing that key is what
         * armed it. `undefined` leaves `needsUpdate` false and the row alone.
         * Profile sync has its own path (`ensureUserSynchronized`), which is
         * handed real values by a caller that has them.
         *
         * The `id` is a fresh uuid rather than `String(result.user.id)` for the
         * same reason the return value changed. It is only read on the create
         * branch, where Payload has a row and Shipkit does not, and offering
         * Payload's id there is the exact provenance of the production rows
         * whose ids are the literal strings "1" and "2". Nothing correlates the
         * two tables by id: every lookup here is by email. So Payload ids no
         * longer enter the column at all.
         */
        const shipkitUser = await userService.ensureUserExists({
          id: AuthService.generateConsistentId(),
          email: result.user.email,
        });

        const user = {
          id: shipkitUser.id,
          name: result.user.email,
          email: result.user.email,
          emailVerified: null,
          image: null,
          payloadToken: result.token,
        };

        // logger.info("User authenticated successfully:", user.id);
        return user;
      } catch (error) {
        // Re-throw credential errors as-is, wrap unexpected errors
        if (error instanceof Error && error.message === STATUS_CODES.CREDENTIALS.message) {
          throw error;
        }
        logger.error("Authentication error:", error);
        throw new Error(STATUS_CODES.AUTH_ERROR.message);
      }
    } catch (error) {
      // Re-throw known auth errors without logging again
      if (
        error instanceof Error &&
        (error.message === STATUS_CODES.CREDENTIALS.message ||
          error.message === STATUS_CODES.AUTH_ERROR.message)
      ) {
        throw error;
      }
      logger.error("Unexpected auth error:", error);
      throw error;
    }
  },

  async verifyEmail(token: string): Promise<{ ok: boolean; message: string }> {
    if (!env.NEXT_PUBLIC_FEATURE_PAYLOAD_ENABLED) {
      return { ok: false, message: "Email verification not available" };
    }

    try {
      const payload = await getPayloadClient();
      if (!payload) {
        return { ok: false, message: "Payload not available" };
      }

      // Verify the email token
      await payload.verifyEmail({
        collection: "users",
        token,
      });

      return { ok: true, message: "Email verified successfully" };
    } catch (error) {
      logger.error("Error verifying email:", error);
      return { ok: false, message: "Failed to verify email" };
    }
  },

  async resetPasswordViaCMS(
    token: string,
    password: string
  ): Promise<{ ok: boolean; message: string }> {
    if (!env.NEXT_PUBLIC_FEATURE_PAYLOAD_ENABLED) {
      return { ok: false, message: "Password reset not available" };
    }

    try {
      const payload = await getPayloadClient();
      if (!payload) {
        return { ok: false, message: "Payload not available" };
      }

      // Reset the password using Payload CMS
      await payload.resetPassword({
        collection: "users",
        data: { token, password },
        overrideAccess: true,
      });

      return { ok: true, message: "Password reset successful" };
    } catch (error) {
      logger.error("Error resetting password:", error);
      return { ok: false, message: "Failed to reset password" };
    }
  },

  async updateUserProfile(
    userId: string,
    updates: Partial<User>
  ): Promise<{ ok: boolean; message?: string; user?: User }> {
    try {
      // Get the current user data
      const user = await db?.query.users.findFirst({
        where: eq(users.id, userId),
      });

      if (!user) {
        return { ok: false, message: "User not found" };
      }

      // Prepare the data for Payload CMS update
      const payloadUpdateData: Record<string, any> = {};
      if (updates.email) payloadUpdateData.email = updates.email;
      if (updates.name) payloadUpdateData.name = updates.name;

      // Update user in Payload CMS
      const payload = await getPayloadClient();
      if (Object.keys(payloadUpdateData).length > 0 && payload) {
        try {
          await payload.update({
            collection: "users",
            id: user.id,
            data: payloadUpdateData,
          });
        } catch (payloadError) {
          logger.warn("Failed to update user in Payload:", payloadError);
        }
      }

      // Update user in Shipkit database
      if (db) {
        const shipkitUpdateData = { ...updates };
        delete shipkitUpdateData.id; // Don't update the ID
        delete shipkitUpdateData.createdAt; // Don't update creation timestamp

        await db
          .update(users)
          .set({
            ...shipkitUpdateData,
            updatedAt: new Date(),
          })
          .where(eq(users.id, userId));
      }

      // Get the updated user data
      const updatedUser = await db?.query.users.findFirst({
        where: eq(users.id, userId),
      });

      return {
        ok: true,
        message: "Profile updated successfully",
        user: updatedUser as User,
      };
    } catch (error) {
      logger.error("Error updating user profile:", error);
      return { ok: false, message: "Failed to update user profile" };
    }
  },

  async deleteUserAccount(userId: string): Promise<{ ok: boolean; message?: string }> {
    try {
      // Check if the user exists
      const user = await db?.query.users.findFirst({
        where: eq(users.id, userId),
      });

      if (!user) {
        return { ok: false, message: "User not found" };
      }

      // Delete from Payload CMS first: that record holds the credentials, so it
      // is the half that matters. A failure here has to be reported as a
      // failure -- telling the user their account is gone while a signable-in
      // Payload record survives is worse than telling them to retry. Leaving
      // the Shipkit row in place also keeps the two stores consistent, so the
      // retry can actually succeed.
      const payload = await getPayloadClient();
      if (payload) {
        try {
          await payload.delete({
            collection: "users",
            id: userId,
          });
        } catch (payloadError) {
          logger.error("Failed to delete user from Payload:", payloadError);
          return { ok: false, message: "Failed to delete user account" };
        }
      }

      // Delete from Shipkit database. If this throws, the outer catch reports
      // ok:false, which is honest: the credentials are already revoked and only
      // an orphaned Shipkit row is left behind.
      if (db) {
        await db.delete(users).where(eq(users.id, userId));
      }

      return { ok: true, message: "Account deleted successfully" };
    } catch (error) {
      logger.error("Error deleting user account:", error);
      return { ok: false, message: "Failed to delete user account" };
    }
  },

  async createUserViaCMS(userData: {
    email: string;
    password: string;
    name?: string;
  }): Promise<{ user?: any; error?: string }> {
    const payload = await getPayloadClient();
    if (!payload) {
      return { error: "Payload not available" };
    }

    try {
      // Check if user already exists
      const existingUsers = await payload.find({
        collection: "users",
        where: { email: { equals: userData.email } },
      });

      if (existingUsers.docs.length > 0) {
        return { error: "User with this email already exists" };
      }

      // Payload is not the only place an account can already exist; see the
      // matching note in `signUpWithCredentials` (LAC-5087).
      const existingShipkitUser = await findUserByEmail(userData.email);
      if (existingShipkitUser) {
        logger.warn("Refused CMS user creation for an email that already has an account", {
          email: userData.email,
          userId: existingShipkitUser.id,
        });
        return { error: "User with this email already exists" };
      }

      // Generate a consistent ID for the new user
      const userId = this.generateConsistentId();

      // Create user in Payload CMS
      const newUser = await payload.create({
        collection: "users",
        data: {
          id: userId as any,
          email: userData.email,
          password: userData.password,
          // Never an admin. The Payload row is a password store for
          // credentials sign-in; CMS access is granted separately.
          role: "user",
        },
      });

      if (!newUser) {
        return { error: "Failed to create user" };
      }

      // Create user in Shipkit database
      await userService.ensureUserExists({
        id: userId,
        email: userData.email,
        name: userData.name ?? userData.email,
        image: null,
      });

      return { user: newUser };
    } catch (error) {
      logger.error("Error creating user via CMS:", error);
      return { error: "Failed to create user" };
    }
  },

  async forgotPasswordViaCMS(email: string): Promise<{ ok: boolean; message: string }> {
    const payload = await getPayloadClient();
    if (!payload) {
      return { ok: false, message: "Password reset not available" };
    }

    try {
      // Check if user exists
      const existingUsers = await payload.find({
        collection: "users",
        where: { email: { equals: email } },
      });

      if (existingUsers.docs.length === 0) {
        // Return success even when user doesn't exist to prevent email enumeration
        return {
          ok: true,
          message: PASSWORD_RESET_SENT_MESSAGE,
        };
      }

      // Send password reset email
      await payload.forgotPassword({
        collection: "users",
        data: { email },
      });

      // Byte-identical to the unknown-email branch above. `ok` already matched;
      // a differing `message` was an existence oracle wherever it got surfaced.
      return { ok: true, message: PASSWORD_RESET_SENT_MESSAGE };
    } catch (error) {
      logger.error("Error initiating password reset:", error);
      // Return generic message for security
      return { ok: false, message: "An error occurred" };
    }
  },

  async resetPasswordViaCMS2(
    token: string,
    password: string
  ): Promise<{ ok: boolean; message: string }> {
    const payload = await getPayloadClient();
    if (!payload) {
      return { ok: false, message: "Password reset not available" };
    }

    try {
      await payload.resetPassword({
        collection: "users",
        data: { token, password },
        overrideAccess: true,
      });

      return { ok: true, message: "Password reset successful" };
    } catch (error) {
      logger.error("Error resetting password:", error);
      return { ok: false, message: "Invalid or expired token" };
    }
  },

  async signInViaCMS(email: string, password: string): Promise<{ user?: any; error?: string }> {
    const payload = await getPayloadClient();
    if (!payload) {
      return { error: "Authentication not available" };
    }

    try {
      // Check if user exists first
      const existingUsers = await payload.find({
        collection: "users",
        where: { email: { equals: email } },
        limit: 1,
      });

      if (!existingUsers.docs.length) {
        return { error: "Invalid credentials" };
      }

      // If user exists, try to log in
      try {
        const result = await payload.login({
          collection: "users",
          data: { email, password },
        });

        if (!result.user || !result.token) {
          return { error: "Invalid credentials" };
        }

        // Create a user object to return
        const user = {
          id: String(result.user.id),
          name: result.user.email,
          email: result.user.email,
          token: result.token,
        };

        // Ensure the user exists in the Shipkit database.
        // No `name`/`image` for the same reason as `validateCredentials`: both
        // would be the email address and `null`, and this is a sign-in, so the
        // row it finds already has whatever the owner set. This function has no
        // caller in `src` today; fixed anyway because it is the same path.
        await userService.ensureUserExists({
          id: user.id,
          email: user.email,
        });

        return { user };
      } catch (loginError) {
        logger.warn("Login failed:", loginError);
        return { error: "Invalid credentials" };
      }
    } catch (error) {
      logger.error("Authentication error:", error);
      return { error: "Authentication error" };
    }
  },
} as const;
