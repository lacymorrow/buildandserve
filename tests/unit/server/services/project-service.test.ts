import { afterEach, describe, expect, it, vi } from "vitest";

const SERVICE = "@/server/services/project-service";

/**
 * Loads the service against a stub database. `membership` is the row
 * `db.query.teamMembers.findFirst` resolves to; `undefined` means "no such row".
 */
const loadService = async (options: { hasDb?: boolean; membership?: unknown } = {}) => {
  const { hasDb = true, membership } = options;
  vi.resetModules();

  const findManyProjects = vi.fn(async () => []);
  const findFirstTeamMember = vi.fn(async () => membership);

  const db = hasDb
    ? {
        query: {
          projects: { findMany: findManyProjects },
          teamMembers: { findFirst: findFirstTeamMember },
        },
      }
    : undefined;

  vi.doMock("@/server/db", () => ({
    db,
    isDatabaseInitialized: async () => hasDb,
    safeDbExecute: async (_cb: unknown, defaultValue: unknown) => defaultValue,
  }));
  vi.doMock("@/server/services/team-service", () => ({ teamService: {} }));

  const { projectService } = await import(SERVICE);
  return { projectService, findManyProjects, findFirstTeamMember };
};

describe("ProjectService.userHasAccessToTeam", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("@/server/db");
    vi.doUnmock("@/server/services/team-service");
  });

  it("is true when a team membership row exists", async () => {
    const { projectService, findFirstTeamMember } = await loadService({
      membership: { id: "tm-1", userId: "user-a", teamId: "team-a", role: "member" },
    });

    await expect(projectService.userHasAccessToTeam("user-a", "team-a")).resolves.toBe(true);
    expect(findFirstTeamMember).toHaveBeenCalledTimes(1);
  });

  it("is false when the user has no membership row for that team", async () => {
    const { projectService } = await loadService({ membership: undefined });

    await expect(projectService.userHasAccessToTeam("user-a", "team-b")).resolves.toBe(false);
  });

  // Fail closed. Without a database there is nothing that can prove
  // membership, and this route's local-storage fallback is window-gated, so it
  // reads back empty on the server anyway.
  it("is false when no database is configured", async () => {
    const { projectService } = await loadService({ hasDb: false });

    await expect(projectService.userHasAccessToTeam("user-a", "team-a")).resolves.toBe(false);
  });
});

describe("ProjectService.getTeamProjects", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("@/server/db");
    vi.doUnmock("@/server/services/team-service");
  });

  it("selects only public member columns, never the password hash or role", async () => {
    const { projectService, findManyProjects } = await loadService();

    await projectService.getTeamProjects("team-a");

    const query = findManyProjects.mock.calls[0]?.[0] as any;
    const columns = query?.with?.members?.with?.user?.columns;

    // An explicit allowlist, not `user: true`: Drizzle's `true` means "every
    // column", and the users table carries `password` and `role`.
    expect(columns).toBeDefined();
    expect(Object.keys(columns).sort()).toEqual(["email", "id", "image", "name"]);
    expect(columns).not.toHaveProperty("password");
    expect(columns).not.toHaveProperty("role");
  });
});
