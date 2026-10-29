import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-5238, the authorization half.
 *
 * Adding a session check to the team and project actions stops anonymous
 * callers and nothing else: `deleteTeam(teamId)` with any valid session is
 * still a cross-tenant delete. These are the checks that ask whether the caller
 * belongs to the thing they named, and they live in the service next to
 * `deleteTeam`'s own `type === "personal"` guard rather than in the action, so
 * a second caller of the service cannot skip them.
 *
 * The no-database case is a test rather than a note. The `if (!db)` branches in
 * these services fall back to per-request local storage, which cannot answer an
 * authorization question about a real caller, so "I don't know" has to refuse.
 */

const state = vi.hoisted(() => ({
  db: undefined as unknown,
}));

const mocks = vi.hoisted(() => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
  teamMemberFindFirst: vi.fn(),
  projectMemberFindFirst: vi.fn(),
  projectFindFirst: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({ logger: mocks.logger }));
vi.mock("@/server/db", () => ({
  get db() {
    return state.db;
  },
}));
vi.mock("@/lib/local-storage/project-storage", () => ({
  LocalProjectStorage: {
    createProject: vi.fn(),
    getTeamProjects: vi.fn(),
    userHasAccessToProject: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: vi.fn(),
    addProjectMember: vi.fn(),
    removeProjectMember: vi.fn(),
    updateProjectMemberRole: vi.fn(),
    getProjectMembers: vi.fn(),
  },
}));

import { projectService } from "@/server/services/project-service";
import { teamService } from "@/server/services/team-service";

const liveTeam = { deletedAt: null };

const withDatabase = () => {
  state.db = {
    query: {
      teamMembers: { findFirst: mocks.teamMemberFindFirst },
      projectMembers: { findFirst: mocks.projectMemberFindFirst },
      projects: { findFirst: mocks.projectFindFirst },
    },
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  withDatabase();
  mocks.teamMemberFindFirst.mockResolvedValue(undefined);
  mocks.projectMemberFindFirst.mockResolvedValue(undefined);
  mocks.projectFindFirst.mockResolvedValue(undefined);
});

describe("teamService.getTeamRole", () => {
  it("returns the membership role", async () => {
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "owner", team: liveTeam });

    await expect(teamService.getTeamRole("team_1", "user_1")).resolves.toBe("owner");
  });

  it("returns null for a non-member", async () => {
    await expect(teamService.getTeamRole("team_1", "stranger")).resolves.toBeNull();
  });

  it("returns null for a membership of a soft-deleted team", async () => {
    mocks.teamMemberFindFirst.mockResolvedValue({
      role: "owner",
      team: { deletedAt: new Date() },
    });

    await expect(teamService.getTeamRole("team_1", "user_1")).resolves.toBeNull();
  });
});

describe("teamService.requireTeamRole", () => {
  it("passes an owner", async () => {
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "owner", team: liveTeam });

    await expect(teamService.requireTeamRole("team_1", "user_1")).resolves.toBe("owner");
  });

  it("passes an admin", async () => {
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "admin", team: liveTeam });

    await expect(teamService.requireTeamRole("team_1", "user_1")).resolves.toBe("admin");
  });

  it("refuses a plain member", async () => {
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "member", team: liveTeam });

    await expect(teamService.requireTeamRole("team_1", "user_1")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("refuses a signed-in stranger", async () => {
    await expect(teamService.requireTeamRole("team_victim", "attacker")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("gives a stranger and an under-privileged member the same message", async () => {
    const stranger = await teamService
      .requireTeamRole("team_victim", "attacker")
      .catch((error: Error) => error.message);
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "member", team: liveTeam });
    const member = await teamService
      .requireTeamRole("team_victim", "user_1")
      .catch((error: Error) => error.message);

    expect(stranger).toBe(member);
  });

  it("fails closed with no database", async () => {
    state.db = undefined;

    await expect(teamService.requireTeamRole("team_1", "user_1")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });
});

describe("teamService.requireTeamMembership", () => {
  it("passes a plain member", async () => {
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "member", team: liveTeam });

    await expect(teamService.requireTeamMembership("team_1", "user_1")).resolves.toBe("member");
  });

  it("refuses a stranger", async () => {
    await expect(
      teamService.requireTeamMembership("team_victim", "attacker")
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("projectService.getProjectRole", () => {
  it("takes the project membership row when nothing outranks it", async () => {
    mocks.projectMemberFindFirst.mockResolvedValue({ role: "owner" });

    await expect(projectService.getProjectRole("project_1", "user_1")).resolves.toEqual({
      role: "owner",
      via: "project",
    });
  });

  it("takes the higher of the project row and the team role, not the project row", async () => {
    // The lockout: a project admin adds the team owner to the project as a
    // plain member, and project-first resolution would demote them to it.
    mocks.projectMemberFindFirst.mockResolvedValue({ role: "member" });
    mocks.projectFindFirst.mockResolvedValue({ id: "project_1", teamId: "team_1" });
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "owner", team: liveTeam });

    await expect(projectService.getProjectRole("project_1", "team_owner")).resolves.toEqual({
      role: "owner",
      via: "team",
    });
  });

  it("keeps a project role that outranks the team role", async () => {
    mocks.projectMemberFindFirst.mockResolvedValue({ role: "owner" });
    mocks.projectFindFirst.mockResolvedValue({ id: "project_1", teamId: "team_1" });
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "admin", team: liveTeam });

    await expect(projectService.getProjectRole("project_1", "user_1")).resolves.toEqual({
      role: "owner",
      via: "project",
    });
  });

  it("resolves a tie to the project row", async () => {
    mocks.projectMemberFindFirst.mockResolvedValue({ role: "admin" });
    mocks.projectFindFirst.mockResolvedValue({ id: "project_1", teamId: "team_1" });
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "admin", team: liveTeam });

    await expect(projectService.getProjectRole("project_1", "user_1")).resolves.toEqual({
      role: "admin",
      via: "project",
    });
  });

  it("does not let an unranked project role outrank nothing at all", async () => {
    mocks.projectMemberFindFirst.mockResolvedValue({ role: "viewer" });

    await expect(projectService.getProjectRole("project_1", "user_1")).resolves.toEqual({
      role: "viewer",
      via: "project",
    });
  });

  it("falls back to an owner of the project's team", async () => {
    mocks.projectFindFirst.mockResolvedValue({ id: "project_1", teamId: "team_1" });
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "owner", team: liveTeam });

    await expect(projectService.getProjectRole("project_1", "team_owner")).resolves.toEqual({
      role: "owner",
      via: "team",
    });
  });

  it("does not let a plain team member inherit a project role", async () => {
    mocks.projectFindFirst.mockResolvedValue({ id: "project_1", teamId: "team_1" });
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "member", team: liveTeam });

    await expect(projectService.getProjectRole("project_1", "user_1")).resolves.toBeNull();
  });

  it("returns null for a project that does not exist", async () => {
    await expect(projectService.getProjectRole("project_nope", "user_1")).resolves.toBeNull();
  });
});

describe("projectService.requireProjectRole", () => {
  it("passes a project owner", async () => {
    mocks.projectMemberFindFirst.mockResolvedValue({ role: "owner" });

    await expect(projectService.requireProjectRole("project_1", "user_1")).resolves.toBe("owner");
  });

  it("refuses a project member at too low a role", async () => {
    mocks.projectMemberFindFirst.mockResolvedValue({ role: "viewer" });

    await expect(projectService.requireProjectRole("project_1", "user_1")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("refuses a signed-in stranger", async () => {
    await expect(
      projectService.requireProjectRole("project_victim", "attacker")
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("fails closed with no database", async () => {
    state.db = undefined;

    await expect(projectService.requireProjectRole("project_1", "user_1")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });
});

/**
 * LAC-5489 findings 4 and 5. `requireTeamRole` says the caller manages the
 * team; it says nothing about the member they are acting on. Without these an
 * admin could promote itself to owner, or delete the owner's row and be left
 * the sole manager.
 */
describe("teamService.requireMemberChangeAllowed", () => {
  it("refuses an admin granting ownership", async () => {
    await expect(
      teamService.requireMemberChangeAllowed("team_1", "admin", "self", "owner")
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("lets an owner grant ownership", async () => {
    await expect(
      teamService.requireMemberChangeAllowed("team_1", "owner", "successor", "owner")
    ).resolves.toBeUndefined();
  });

  it("refuses an admin removing the owner", async () => {
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "owner", team: liveTeam });

    await expect(
      teamService.requireMemberChangeAllowed("team_1", "admin", "the_owner")
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses an admin demoting the owner", async () => {
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "owner", team: liveTeam });

    await expect(
      teamService.requireMemberChangeAllowed("team_1", "admin", "the_owner", "member")
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("lets an admin remove a plain member", async () => {
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "member", team: liveTeam });

    await expect(
      teamService.requireMemberChangeAllowed("team_1", "admin", "someone")
    ).resolves.toBeUndefined();
  });

  it("lets an owner remove another owner", async () => {
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "owner", team: liveTeam });

    await expect(
      teamService.requireMemberChangeAllowed("team_1", "owner", "co_owner")
    ).resolves.toBeUndefined();
  });
});

describe("projectService.requireMemberChangeAllowed", () => {
  it("refuses a project admin granting ownership", async () => {
    await expect(
      projectService.requireMemberChangeAllowed("project_1", "admin", "self", "owner")
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses a project admin removing the project owner", async () => {
    mocks.projectMemberFindFirst.mockResolvedValue({ role: "owner" });

    await expect(
      projectService.requireMemberChangeAllowed("project_1", "admin", "the_owner")
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("protects a team owner who holds only a plain project row", async () => {
    mocks.projectMemberFindFirst.mockResolvedValue({ role: "member" });
    mocks.projectFindFirst.mockResolvedValue({ id: "project_1", teamId: "team_1" });
    mocks.teamMemberFindFirst.mockResolvedValue({ role: "owner", team: liveTeam });

    await expect(
      projectService.requireMemberChangeAllowed("project_1", "admin", "team_owner")
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("lets a project admin add a plain member", async () => {
    await expect(
      projectService.requireMemberChangeAllowed("project_1", "admin", "newcomer", "member")
    ).resolves.toBeUndefined();
  });
});
