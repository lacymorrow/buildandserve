/**
 * `isAdmin()` with more than one account row per email (LAC-5087).
 *
 * `shipkit_user.email` is declared `.unique()` in the schema and is not unique
 * on production: that table carries one index, the primary key on `id`. Four
 * emails there have more than one row. `isAdmin()` resolved the account with
 * an unordered `findFirst`, so with two matching rows Postgres returned
 * whichever it reached first and that row alone decided all three checks.
 * Admin status was a coin flip that moved with scan order and VACUUM.
 *
 * The rule now: a check grants only when every row that could be the caller
 * satisfies it, and a `userId` that resolves is preferred over the email
 * entirely. These tests pin both halves.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  dbFindFirst: vi.fn(),
  dbFindMany: vi.fn(),
  hasPermission: vi.fn(),
  isAdminByEmailConfig: vi.fn(),
  loggerWarn: vi.fn(),
}));

vi.mock("@/server/db", () => ({
  db: {
    query: { users: { findFirst: mocks.dbFindFirst, findMany: mocks.dbFindMany } },
  },
}));

vi.mock("@/server/services/rbac", () => ({
  rbacService: { hasPermission: mocks.hasPermission },
}));

vi.mock("@/config/admin-config", () => ({
  adminConfig: {
    emails: [],
    domains: [],
    isAdminByEmailConfig: mocks.isAdminByEmailConfig,
  },
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: mocks.loggerWarn, error: vi.fn() },
}));

const { isAdmin } = await import("@/server/services/admin-service");

const EMAIL = "duplicated@shipkit.test";

/** The real account: OAuth, verified, holds the admin role. */
const adminRow = { id: "real-admin", role: "admin", emailVerified: new Date() };
/** The duplicate the Payload sync minted: unverified, ordinary role. */
const duplicateRow = { id: "payload-1", role: "user", emailVerified: null };

describe("isAdmin with duplicate rows per email (LAC-5087)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isAdminByEmailConfig.mockReturnValue(false);
    mocks.hasPermission.mockResolvedValue(false);
    mocks.dbFindFirst.mockResolvedValue(undefined);
    mocks.dbFindMany.mockResolvedValue([]);
  });

  describe("resolving by email alone", () => {
    it("does not grant the role just because one of the rows carries it", async () => {
      // The escalation this closes: whoever can sign in as the weaker row
      // inherits the stronger row's admin rights. `isAdmin` is handed an email
      // and cannot tell which of the two the session belongs to.
      mocks.dbFindMany.mockResolvedValue([adminRow, duplicateRow]);

      expect(await isAdmin({ email: EMAIL })).toBe(false);
    });

    it("grants the role when every row agrees, in either order", async () => {
      const both = [
        { id: "row-a", role: "admin", emailVerified: new Date() },
        { id: "row-b", role: "admin", emailVerified: new Date() },
      ];

      mocks.dbFindMany.mockResolvedValue(both);
      expect(await isAdmin({ email: EMAIL })).toBe(true);

      // The old `findFirst` made the answer depend on which row came back.
      // Reversing the set must not change it.
      mocks.dbFindMany.mockResolvedValue([...both].reverse());
      expect(await isAdmin({ email: EMAIL })).toBe(true);
    });

    it("refuses a config match unless every row is verified", async () => {
      mocks.isAdminByEmailConfig.mockReturnValue(true);
      mocks.dbFindMany.mockResolvedValue([
        { id: "row-a", role: "user", emailVerified: new Date() },
        { id: "row-b", role: "user", emailVerified: null },
      ]);

      expect(await isAdmin({ email: EMAIL })).toBe(false);
    });

    it("still grants a config match when every row is verified", async () => {
      // The production case for `lacymorrow0@gmail.com`: two rows, both
      // verified, named by ADMIN_EMAIL. This must keep working, or merging the
      // duplicates becomes a prerequisite for anyone reaching `(admin)`.
      mocks.isAdminByEmailConfig.mockReturnValue(true);
      mocks.dbFindMany.mockResolvedValue([
        { id: "row-a", role: "user", emailVerified: new Date() },
        { id: "row-b", role: "user", emailVerified: new Date() },
      ]);

      expect(await isAdmin({ email: EMAIL })).toBe(true);
    });

    it("requires the RBAC grant on every row", async () => {
      mocks.dbFindMany.mockResolvedValue(
        [adminRow, duplicateRow].map((row) => ({ ...row, role: "user" }))
      );
      mocks.hasPermission.mockImplementation(async (id: string) => id === "real-admin");

      expect(await isAdmin({ email: EMAIL })).toBe(false);
      expect(mocks.hasPermission).toHaveBeenCalledWith("real-admin", "system", "admin");
      expect(mocks.hasPermission).toHaveBeenCalledWith("payload-1", "system", "admin");
    });

    it("logs the ambiguity so the duplicate set can be found and merged", async () => {
      mocks.dbFindMany.mockResolvedValue([adminRow, duplicateRow]);

      await isAdmin({ email: EMAIL });

      expect(mocks.loggerWarn).toHaveBeenCalledWith(
        expect.stringContaining("more than one account row"),
        expect.objectContaining({ email: EMAIL, rowCount: 2 })
      );
    });

    it("grants nothing when the email matches no row", async () => {
      mocks.isAdminByEmailConfig.mockReturnValue(true);
      mocks.dbFindMany.mockResolvedValue([]);

      // `[].every(...)` is true, so the empty set has to be excluded explicitly
      // or an unknown address becomes an admin.
      expect(await isAdmin({ email: EMAIL })).toBe(false);
    });
  });

  describe("resolving by userId", () => {
    it("uses the row found by id and ignores the duplicates entirely", async () => {
      mocks.dbFindFirst.mockResolvedValue({ ...adminRow, email: EMAIL });
      mocks.dbFindMany.mockResolvedValue([adminRow, duplicateRow]);

      expect(await isAdmin({ email: EMAIL, userId: "real-admin" })).toBe(true);
      // The primary key is the one unique index this table really has, so no
      // email lookup is needed once it resolves.
      expect(mocks.dbFindMany).not.toHaveBeenCalled();
    });

    it("denies the duplicate row's own id even though its twin is an admin", async () => {
      mocks.dbFindFirst.mockResolvedValue({ ...duplicateRow, email: EMAIL });
      mocks.dbFindMany.mockResolvedValue([adminRow, duplicateRow]);

      expect(await isAdmin({ email: EMAIL, userId: "payload-1" })).toBe(false);
    });

    it("falls back to the email set when the id belongs to a different account", async () => {
      // `auth.config` passes an OAuth profile id or a Payload id as `user.id`
      // on some paths. An id that resolves to another account must not
      // authorize that account's row.
      mocks.dbFindFirst.mockResolvedValue({
        id: "someone-else",
        role: "admin",
        email: "other@shipkit.test",
        emailVerified: new Date(),
      });
      mocks.dbFindMany.mockResolvedValue([duplicateRow]);
      mocks.hasPermission.mockResolvedValue(false);

      expect(await isAdmin({ email: EMAIL, userId: "someone-else" })).toBe(false);
      expect(mocks.dbFindMany).toHaveBeenCalled();
      // Check 3 has to fall back to the email set too. Carrying the rejected
      // id into RBAC would authorize the account checks 1 and 2 just refused.
      expect(mocks.hasPermission).toHaveBeenCalledWith("payload-1", "system", "admin");
      expect(mocks.hasPermission).not.toHaveBeenCalledWith("someone-else", "system", "admin");
    });

    it("does not grant on an RBAC permission held by the rejected id", async () => {
      // The teeth of the test above. `someone-else` holds `system:admin`; the
      // row that actually matches this email does not. Granting here would
      // mean a provider profile id in `session.user.id` reaches another
      // account's permissions.
      mocks.dbFindFirst.mockResolvedValue({
        id: "someone-else",
        role: "user",
        email: "other@shipkit.test",
        emailVerified: new Date(),
      });
      mocks.dbFindMany.mockResolvedValue([duplicateRow]);
      mocks.hasPermission.mockImplementation(async (id: string) => id === "someone-else");

      expect(await isAdmin({ email: EMAIL, userId: "someone-else" })).toBe(false);
    });

    it("falls back to the email set when the id resolves to no row", async () => {
      mocks.dbFindFirst.mockResolvedValue(undefined);
      mocks.dbFindMany.mockResolvedValue([{ ...adminRow }]);

      expect(await isAdmin({ email: EMAIL, userId: "payload-id-7" })).toBe(true);
    });

    it("checks RBAC against an explicit userId that matches no row at all", async () => {
      mocks.dbFindFirst.mockResolvedValue(undefined);
      mocks.dbFindMany.mockResolvedValue([]);
      mocks.hasPermission.mockResolvedValue(true);

      expect(await isAdmin({ email: EMAIL, userId: "rbac-only" })).toBe(true);
      expect(mocks.hasPermission).toHaveBeenCalledWith("rbac-only", "system", "admin");
    });
  });
});
