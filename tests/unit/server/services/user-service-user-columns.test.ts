/**
 * Regression tests for the password-hash leak in `user-service` (LAC-4833).
 * Background: `src/server/db/public-user-columns.ts`.
 *
 * Four reads here used Drizzle's relational `user: true`, which selects every
 * column of `users`. None of the four has a caller in `src/` today, so these
 * guard a template API surface rather than a live request path.
 *
 * These assert on the query configuration handed to Drizzle rather than on
 * returned rows: the column choice is the bug, and a mock that never stores a
 * password would make a row-shaped assertion pass against the leak.
 */

import { beforeEach, describe, it, vi } from "vitest";
import { expectPublicUserColumns } from "../../../helpers/user-columns";

const mocks = vi.hoisted(() => ({
  projectMembersFindMany: vi.fn(),
  teamMembersFindMany: vi.fn(),
}));

vi.mock("@/server/db", () => ({
  db: {
    query: {
      projectMembers: { findMany: mocks.projectMembersFindMany },
      teamMembers: { findMany: mocks.teamMembersFindMany },
    },
  },
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { userService } = await import("@/server/services/user-service");

describe("user-service never selects the whole users row (LAC-4833)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.projectMembersFindMany.mockResolvedValue([]);
    mocks.teamMembersFindMany.mockResolvedValue([]);
  });

  it("getUserProjects selects only the public user columns", async () => {
    await userService.getUserProjects("user-1");

    const config = mocks.projectMembersFindMany.mock.calls.at(-1)?.[0];
    expectPublicUserColumns(config?.with?.project?.with?.members?.with?.user?.columns);
  });

  it("getUserTeams selects only the public user columns", async () => {
    await userService.getUserTeams("user-1");

    const config = mocks.teamMembersFindMany.mock.calls.at(-1)?.[0];
    expectPublicUserColumns(config?.with?.team?.with?.members?.with?.user?.columns);
  });

  it("getTeamUsers selects only the public user columns", async () => {
    await userService.getTeamUsers("team-1");

    const config = mocks.teamMembersFindMany.mock.calls.at(-1)?.[0];
    expectPublicUserColumns(config?.with?.user?.columns);
  });

  it("getProjectUsers selects only the public user columns", async () => {
    await userService.getProjectUsers("project-1");

    const config = mocks.projectMembersFindMany.mock.calls.at(-1)?.[0];
    expectPublicUserColumns(config?.with?.user?.columns);
  });
});
