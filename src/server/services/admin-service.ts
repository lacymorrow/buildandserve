import { eq } from "drizzle-orm";
import { cache } from "react";
import { adminConfig } from "@/config/admin-config";
import { logger } from "@/lib/logger";
import { db } from "@/server/db";
import { users } from "@/server/db/schema";
import { rbacService } from "@/server/services/rbac";
import { userByEmailOrder } from "@/server/services/user-identity";

/**
 * Admin service for server-side admin checking
 * This service is the single source of truth for admin status
 */

/** The only columns that decide admin status. */
interface AdminCandidate {
  id: string;
  role: string;
  emailVerified: Date | null;
}

/**
 * The account row(s) an admin decision has to be made from.
 *
 * `shipkit_user.email` has no unique index on production, so an email can
 * name more than one row (LAC-5087). An email lookup therefore returns a set,
 * not a record, and the caller has to treat it as one.
 *
 * When a `userId` is available it is preferred, because the primary key is
 * the one index this table really has and a row found by it cannot be
 * ambiguous. It is only accepted when that row carries the email the caller
 * asked about: `auth.config` passes an OAuth profile id or a Payload id as
 * `user.id` on some paths, and an id that resolves to a different account
 * must fall through to the email set rather than authorize the wrong row.
 */
async function resolveAdminCandidates({
  email,
  userId,
}: {
  email: string;
  userId?: string;
}): Promise<AdminCandidate[]> {
  if (!db) {
    return [];
  }

  const normalizedEmail = email.toLowerCase();

  if (userId) {
    const byId = await db.query.users.findFirst({
      where: eq(users.id, userId),
      columns: { id: true, role: true, email: true, emailVerified: true },
    });

    if (byId?.email?.toLowerCase() === normalizedEmail) {
      return [{ id: byId.id, role: byId.role, emailVerified: byId.emailVerified }];
    }
  }

  const byEmail = await db.query.users.findMany({
    where: eq(users.email, normalizedEmail),
    columns: { id: true, role: true, emailVerified: true },
    orderBy: userByEmailOrder(),
  });

  if (byEmail.length > 1) {
    logger.warn(
      "Email matches more than one account row; admin status requires every row to agree",
      { email: normalizedEmail, rowCount: byEmail.length, userIds: byEmail.map((row) => row.id) }
    );
  }

  return byEmail;
}

/**
 * The admin checks, memoized for the life of one server render.
 *
 * React's cache() keys on argument identity, and objects are keyed by
 * reference through a WeakMap. Every callsite builds a fresh
 * `{ email, userId }` literal, so wrapping the public signature directly
 * would never produce a hit. The key has to be flat primitives, which is why
 * this inner function takes positional arguments and `isAdmin` below does the
 * unpacking.
 *
 * Two consequences worth knowing:
 * - Outside a server render (route handlers, scripts, tests) React's cache()
 *   degrades to a plain call. Correctness does not depend on the memo.
 * - A result reached by swallowing an RBAC error is memoized like any other.
 *   Within a single render that retry would fail the same way, and the
 *   swallowed path returns false, so the sticky answer is the safe one.
 *
 * Every check below is decided over *all* the account rows that could be the
 * caller, and grants only when they agree. See `resolveAdminCandidates` and
 * the note above check 1 for why that is the only safe fold (LAC-5087).
 */
const checkAdmin = cache(async (email: string, userId?: string): Promise<boolean> => {
  // Load the account first. The config check below used to run against the raw
  // email string alone, which meant anyone who could present a matching address
  // was an admin, whether or not they had ever proved they owned it.
  const candidates = await resolveAdminCandidates({ email, userId });

  /*
   * Each check requires *every* candidate row to satisfy it, and an empty set
   * grants nothing.
   *
   * This used to be a `findFirst` with no `ORDER BY`, so with two rows per
   * email Postgres handed back whichever one it reached first and that row
   * alone decided all three checks. Admin status was a coin flip that moved
   * with scan order and VACUUM (LAC-5087).
   *
   * Requiring agreement rather than taking the first match, or the strongest
   * match, is deliberate. `isAdmin` is handed an email and has no way to tell
   * which duplicate row the session in front of it actually belongs to. If
   * any single row could grant, then whoever can sign in as the *weaker* row
   * inherits the stronger row's admin rights, which is the escalation the
   * duplicate-minting bug in `auth-service` makes reachable: register
   * credentials against an existing admin's address and a second row appears.
   * Requiring agreement is the only answer that is correct no matter which
   * row is the real one, and it degrades to "not an admin" on ambiguous data
   * instead of to "admin".
   *
   * It costs nothing in the normal case: one row, and `every` is that row.
   */
  const everyCandidate = (predicate: (candidate: AdminCandidate) => boolean) =>
    candidates.length > 0 && candidates.every(predicate);

  // 1. Static configuration, but only for a real account with a verified email.
  if (adminConfig.isAdminByEmailConfig(email)) {
    if (everyCandidate((candidate) => candidate.emailVerified !== null)) {
      return true;
    }
    logger.warn("Admin config matched an email with no verified account; refusing admin", {
      email,
    });
  }

  // 2. Explicit role on the account.
  if (everyCandidate((candidate) => candidate.role === "admin")) {
    return true;
  }

  /*
   * 3. RBAC permissions.
   *
   * Checked against the resolved candidates, which is the same set checks 1
   * and 2 used. Preferring a passed `userId` here instead would check the very
   * id `resolveAdminCandidates` just *rejected* for carrying a different
   * email, which is the escalation shape this whole function exists to close.
   * It matters because the five call sites now pass `session.user.id`, and on
   * the credentials and OAuth paths that id can be a provider profile id
   * rather than a `shipkit_user.id`.
   *
   * The fallback to a bare `userId` survives for the case it was written for:
   * an explicitly named id that resolved to no row at all. A caller that names
   * a user id is asserting that identity, and some do so for accounts that
   * exist only in the RBAC tables.
   */
  const rbacUserIds =
    candidates.length > 0 ? candidates.map((candidate) => candidate.id) : userId ? [userId] : [];
  if (rbacUserIds.length > 0) {
    try {
      const grants = await Promise.all(
        rbacUserIds.map((id) => rbacService.hasPermission(id, "system", "admin"))
      );

      if (grants.every(Boolean)) {
        return true;
      }
    } catch (error) {
      console.error("Error checking RBAC admin permission:", error);
    }
  }

  // Deliberately no Payload check (LAC-5048).
  //
  // This used to end with "the email exists in Payload's `users` collection,
  // therefore admin", on the theory that membership implied admin panel
  // access. It does not imply anything of the sort. `auth-service` writes an
  // ordinary account into that same collection on normal credentials
  // registration (`signUpWithCredentials`, `createUserViaCMS`,
  // `ensureUserSynchronized`), so on any deployment with Payload enabled
  // every registered user cleared this gate and reached the whole admin
  // surface, including the GitHub collaborator actions.
  //
  // That collection now does carry an admin signal: `role` on
  // `lib/payload/collections/Users.ts`, writable only by an existing admin
  // (LAC-5082). So a Payload check is finally expressible without handing the
  // surface to every signup. It still is not wired up here, deliberately.
  // `users.role` in this database is the source of truth for `(admin)`, and a
  // second source that can diverge from it is a way to be wrong twice. If a
  // Payload check is ever wanted, the only safe shape is `role === "admin"`
  // on the Payload row, never membership in the collection.
  //
  // Checks 1-3 cover the real cases, and an admin who exists only in Payload
  // is better locked out of `(admin)` than every user let in. Payload's own
  // `/cms` panel is unaffected either way: it authenticates against Payload,
  // not against this function.
  return false;
});

/**
 * Check if a user is an admin based on:
 * 1. Email configuration (admin emails and domains), for a verified account
 * 2. Database role check
 * 3. RBAC permissions
 *
 * There used to be a fourth check: existence in Payload's `users` collection.
 * It is gone, and it must not come back in that shape. See the note at the end
 * of `checkAdmin` above (LAC-5048).
 *
 * Memoized per server render; see `checkAdmin` above.
 *
 * @param email The email address to check
 * @param userId Optional user ID for RBAC check
 * @returns Boolean indicating if the user is an admin
 */
export async function isAdmin({
  email,
  userId,
}: {
  email?: string | null;
  userId?: string;
}): Promise<boolean> {
  if (typeof email !== "string") {
    return false;
  }

  // Always pass both positions. React's cache() keys on arguments.length, so
  // calling with one argument and with (email, undefined) would miss.
  return checkAdmin(email, userId);
}

/**
 * Get the list of admin emails
 * Should only be called after verifying the requester is an admin
 *
 * @param requestingEmail The email of the user requesting the admin list
 * @returns Array of admin emails if requester is admin, empty array otherwise
 */
export async function getAdminEmails(requestingEmail?: string | null): Promise<string[]> {
  if (!(await isAdmin({ email: requestingEmail }))) {
    return [];
  }

  return adminConfig.emails;
}

/**
 * Get the list of admin domains
 * Should only be called after verifying the requester is an admin
 *
 * @param requestingEmail The email of the user requesting the admin domains
 * @returns Array of admin domains if requester is admin, empty array otherwise
 */
export async function getAdminDomains(requestingEmail?: string | null): Promise<string[]> {
  const userIsAdmin = await isAdmin({ email: requestingEmail });
  if (userIsAdmin) {
    return adminConfig.domains;
  }
  return [];
}
