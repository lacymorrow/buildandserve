import { asc, eq } from "drizzle-orm";
import { db } from "@/server/db";
import { users } from "@/server/db/schema";

/**
 * Looking an account up by email, deterministically.
 *
 * `shipkit_user.email` is declared `.unique()` in `src/server/db/schema.ts`,
 * and on production it is not. That table carries exactly one index, the
 * primary key on `id`. Shipkit has no drizzle migration history, so
 * `db:generate` emits a full baseline snapshot rather than an incremental and
 * `db:push` never applied the constraint that was declared after prod was
 * built. Four emails currently have more than one row (LAC-5087).
 *
 * That makes every `findFirst` keyed on email a query with no single answer.
 * With two matching rows Postgres returns whichever one it reaches first,
 * which moves with scan order, plan changes and VACUUM, so any decision taken
 * from that row is taken at random. `isAdmin()` was deciding admin status
 * this way.
 *
 * Route email lookups through here instead of calling `findFirst` directly:
 *
 * - `findUserByEmail` when the caller genuinely needs one row. It is ordered,
 *   so the answer is stable from one request to the next.
 * - `findUsersByEmail` when picking a row would itself be the bug, and the
 *   caller has to see the whole set and decide. `admin-service.isAdmin()`
 *   folds over it rather than trusting any single row.
 *
 * Ordering alone does not make duplicates correct. It makes them consistent,
 * which is the difference between a wrong answer you can reproduce and one
 * you cannot. Merging the duplicate rows and applying the real unique index
 * is tracked separately; both touch production data.
 */

/**
 * Oldest row first, primary key as the tie-break so the order is total even
 * when two rows share a `created_at`.
 *
 * Oldest wins because the duplicates on prod were minted *after* the account
 * they duplicate: the Payload sync path created a second row for an email
 * that already had one. The original account is the one holding the payments,
 * teams and files, so it is the one a single-row caller should see.
 *
 * Returns a fresh array per call; drizzle mutates nothing, but a shared
 * module-level array is a trap worth not setting.
 */
export const userByEmailOrder = () => [asc(users.createdAt), asc(users.id)];

/**
 * Every account row matching an email, oldest first.
 *
 * Returns `[]` when the database is unavailable, matching the `db?.` shape
 * the rest of the server uses. A caller that needs to fail closed on an
 * absent database has to say so itself.
 */
export async function findUsersByEmail(email: string) {
  if (!db) {
    return [];
  }

  return db.query.users.findMany({
    where: eq(users.email, email.toLowerCase()),
    orderBy: userByEmailOrder(),
  });
}

/**
 * The single account row for an email, or `undefined`.
 *
 * Drop-in for `db.query.users.findFirst({ where: eq(users.email, …) })`, with
 * the ordering that query was missing. Prefer `findUsersByEmail` when the
 * decision being made should not depend on which duplicate won.
 */
export async function findUserByEmail(email: string) {
  if (!db) {
    return undefined;
  }

  return db.query.users.findFirst({
    where: eq(users.email, email.toLowerCase()),
    orderBy: userByEmailOrder(),
  });
}
