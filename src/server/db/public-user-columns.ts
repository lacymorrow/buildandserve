import { users } from "@/server/db/schema";

/**
 * The only `users` columns that may leave the users table.
 *
 * The row carries `password` (the bcrypt hash written by credentials and setup
 * signup, see `configure-setup.ts`) and `role` alongside the display fields, so
 * any query that selects the whole row hands both to its caller. Drizzle's
 * relational `user: true` means *every* column, which is how
 * `projects-list.tsx` came to serialize a password hash into the RSC payload of
 * a `"use client"` component (LAC-2359, PR #434).
 *
 * Use these for anything that reads a user through a relation or a join. Admin
 * surfaces that genuinely need `role` should select it explicitly at the call
 * site rather than widen this allowlist.
 */
export const PUBLIC_USER_COLUMNS = {
  id: true,
  name: true,
  email: true,
  image: true,
} as const satisfies Partial<Record<keyof typeof users.$inferSelect, true>>;

type PublicUserColumn = keyof typeof PUBLIC_USER_COLUMNS;

/**
 * The same allowlist as column references, for `db.select()` joins where a
 * boolean map does not apply.
 *
 * The mapped type ties this to {@link PUBLIC_USER_COLUMNS}, so adding a column
 * to one without the other is a type error rather than a silent divergence.
 */
export const publicUserSelect: { [K in PublicUserColumn]: (typeof users)[K] } = {
  id: users.id,
  name: users.name,
  email: users.email,
  image: users.image,
};
