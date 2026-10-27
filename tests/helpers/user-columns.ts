/**
 * Shared assertion for the `users` column allowlist (LAC-4833).
 *
 * Why the allowlist exists, and what it protects:
 * {@link file://./../../src/server/db/public-user-columns.ts}.
 */

import { expect } from "vitest";
import { PUBLIC_USER_COLUMNS } from "@/server/db/public-user-columns";

/** Columns that must never appear in a user selection outside the users table. */
const SECRET_COLUMNS = ["password", "role"] as const;

/**
 * Asserts a captured Drizzle `columns` map is exactly the public allowlist.
 *
 * The explicit secret-column checks are redundant with the equality above
 * today, on purpose: they are what fails loudly and by name if someone widens
 * `PUBLIC_USER_COLUMNS` itself.
 */
export const expectPublicUserColumns = (columns: unknown) => {
  expect(columns).toEqual(PUBLIC_USER_COLUMNS);
  for (const column of SECRET_COLUMNS) {
    expect(Object.keys((columns ?? {}) as object)).not.toContain(column);
  }
};
