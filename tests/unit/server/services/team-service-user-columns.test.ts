/**
 * Regression tests for the password-hash leak in `team-service` (LAC-4833).
 * Background: `src/server/db/public-user-columns.ts`.
 *
 * Six reads here took the whole `users` row — four through relational
 * `user: true`, two through an unfiltered `tx.query.users.findFirst` whose
 * result `createTeam` / `createPersonalTeam` embed in what they return. Of
 * those, `createTeam` and `updateTeam` are returned by Server Actions the
 * `"use client"` teams page awaits, so those two put the hash in a browser.
 *
 * These assert on the query configuration the service hands Drizzle, because
 * that is where the column choice lives. A test over returned rows alone would
 * pass against a mock that simply never stored a password.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { expectPublicUserColumns } from "../../../helpers/user-columns";

const mocks = vi.hoisted(() => ({
  teamMembersFindMany: vi.fn(),
  teamsFindFirst: vi.fn(),
  usersFindFirst: vi.fn(),
  txUsersFindFirst: vi.fn(),
  transaction: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@/server/db", () => ({
  db: {
    query: {
      teamMembers: { findMany: mocks.teamMembersFindMany },
      teams: { findFirst: mocks.teamsFindFirst },
      users: { findFirst: mocks.usersFindFirst },
    },
    transaction: mocks.transaction,
    update: mocks.update,
  },
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { teamService } = await import("@/server/services/team-service");

/** A full `users` row, as the database actually returns one. */
const userRow = {
  id: "user-1",
  name: "Ada",
  email: "ada@shipkit.test",
  image: null,
  password: "$2a$10$notarealhashbutthesameshape",
  role: "admin",
  emailVerified: null,
  createdAt: new Date("2026-01-01"),
};

const personalMembership = {
  id: "member-1",
  teamId: "team-1",
  userId: "user-1",
  role: "owner",
  team: {
    id: "team-1",
    name: "Personal",
    type: "personal" as const,
    deletedAt: null,
    createdAt: new Date("2026-01-01"),
  },
};

/**
 * Projects `userRow` through a `columns` filter the way Drizzle does, so the
 * returned object proves the column choice rather than the mock's generosity.
 * Omitting `columns` returns the whole row, which is the leak itself.
 */
const projectUserRow = (config: { columns?: Record<string, true> }) =>
  config?.columns
    ? Object.fromEntries(Object.keys(config.columns).map((key) => [key, (userRow as any)[key]]))
    : userRow;

/** A `db.transaction(cb)` that runs the callback against a minimal tx. */
const runTransaction = () =>
  mocks.transaction.mockImplementation(async (cb: (tx: any) => Promise<unknown>) =>
    cb({
      insert: () => ({
        values: () => ({ returning: async () => [{ id: "created-1" }] }),
      }),
      query: { users: { findFirst: mocks.txUsersFindFirst } },
    })
  );

describe("team-service never selects the whole users row (LAC-4833)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.teamMembersFindMany.mockResolvedValue([personalMembership]);
    mocks.teamsFindFirst.mockResolvedValue({ id: "team-1", members: [] });
    mocks.usersFindFirst.mockImplementation(async (config: any) => projectUserRow(config));
    mocks.txUsersFindFirst.mockImplementation(async (config: any) => projectUserRow(config));
    mocks.update.mockReturnValue({
      set: () => ({
        where: () => ({ returning: async () => [{ id: "team-1", name: "Renamed" }] }),
      }),
    });
    runTransaction();
  });

  it("getPersonalTeam selects only the public user columns", async () => {
    await teamService.getPersonalTeam("user-1");

    const config = mocks.teamsFindFirst.mock.calls.at(-1)?.[0];
    expectPublicUserColumns(config?.with?.members?.with?.user?.columns);
  });

  it("getTeamMembers selects only the public user columns", async () => {
    await teamService.getTeamMembers("team-1");

    const config = mocks.teamMembersFindMany.mock.calls.at(-1)?.[0];
    expectPublicUserColumns(config?.with?.user?.columns);
  });

  it("updateTeam selects only the public user columns", async () => {
    await teamService.updateTeam("team-1", { name: "Renamed" });

    const config = mocks.teamsFindFirst.mock.calls.at(-1)?.[0];
    expectPublicUserColumns(config?.with?.members?.with?.user?.columns);
  });

  it("getUserTeams does not load a user relation at all", async () => {
    // Its `.map` returns `{ team, role }` and drops the relation, so this one
    // never left the process. It read a password hash out of the database on
    // every dashboard request and discarded it.
    await teamService.getUserTeams("user-1");

    const config = mocks.teamMembersFindMany.mock.calls.at(-1)?.[0];
    expect(config?.with).not.toHaveProperty("user");
  });

  it("createTeam does not return a password hash to its caller", async () => {
    // This one crosses the network: `createTeam` the Server Action returns this
    // object to the `"use client"` teams page.
    const team = await teamService.createTeam("user-1", "New Team");

    const config = mocks.txUsersFindFirst.mock.calls.at(-1)?.[0];
    expectPublicUserColumns(config?.columns);
    expect(JSON.stringify(team)).not.toContain("notarealhash");
  });

  it("createPersonalTeam does not return a password hash to its caller", async () => {
    const team = await teamService.createPersonalTeam("user-1");

    const config = mocks.txUsersFindFirst.mock.calls.at(-1)?.[0];
    expectPublicUserColumns(config?.columns);
    expect(JSON.stringify(team)).not.toContain("notarealhash");
  });

  it("createPersonalTeam's existence check reads no more than an id", async () => {
    await teamService.createPersonalTeam("user-1");

    // The first lookup only feeds an `if (!user)` guard.
    const config = mocks.usersFindFirst.mock.calls.at(0)?.[0];
    expect(config?.columns).toEqual({ id: true });
  });
});
