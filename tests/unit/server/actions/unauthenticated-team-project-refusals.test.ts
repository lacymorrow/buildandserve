import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-5238. Every export of `@/server/actions/teams` and
 * `@/server/actions/projects` took the team id, project id and acting user id
 * as arguments and never read the session, so anyone who could POST a server
 * action id could delete a team, rename a project, or add their own account to
 * someone else's team at owner role.
 *
 * The rule this file enforces is "refused, with no side effect", in three
 * parts:
 *
 * 1. With no session, every export refuses and **no service method runs**. The
 *    second half is the point. LAC-5048 survived its own tests because the
 *    thing being bypassed was mocked away, so a test that only checks the
 *    return value passes against an action that deletes first and refuses
 *    afterwards.
 * 2. With a session but no role on the target, the mutation never runs either.
 *    Authentication alone would still let any signed-in user delete any team.
 * 3. With both, the service is handed the id the **session** proved, never one
 *    that arrived as an argument.
 *
 * `@/server/auth-guard` is never mocked here, and the first case is driven
 * generically over `Object.entries` of each module, so an export added later
 * without a guard fails this file rather than slipping past it.
 */

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
  teamService: {
    requireTeamRole: vi.fn(),
    requireTeamMembership: vi.fn(),
    requireMemberChangeAllowed: vi.fn(),
    createTeam: vi.fn(),
    updateTeam: vi.fn(),
    deleteTeam: vi.fn(),
    addTeamMember: vi.fn(),
    removeTeamMember: vi.fn(),
    updateTeamMemberRole: vi.fn(),
    getTeamMembers: vi.fn(async () => []),
  },
  projectService: {
    requireProjectRole: vi.fn(),
    requireMemberChangeAllowed: vi.fn(),
    createProject: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: vi.fn(),
    addProjectMember: vi.fn(),
    removeProjectMember: vi.fn(),
    updateProjectMemberRole: vi.fn(),
  },
  checkLimit: vi.fn(),
  validateOrThrow: vi.fn(),
  recordAudit: vi.fn(),
  cacheDelete: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: mocks.logger }));
vi.mock("@/server/auth", () => ({ auth: mocks.auth }));

vi.mock("@/server/services/team-service", () => ({
  TEAM_MANAGE_ROLES: ["owner", "admin"],
  teamService: mocks.teamService,
}));
vi.mock("@/server/services/project-service", () => ({
  PROJECT_MANAGE_ROLES: ["owner", "admin"],
  projectService: mocks.projectService,
}));
vi.mock("@/server/services/rate-limit-service", () => ({
  rateLimitService: { checkLimit: mocks.checkLimit },
  rateLimits: { web: { forms: { requests: 10, duration: 60 } } },
}));
vi.mock("@/server/services/validation-service", () => ({
  ValidationService: { validateOrThrow: mocks.validateOrThrow },
}));
vi.mock("@/server/services/cache-service", () => ({
  cacheService: { delete: mocks.cacheDelete },
}));
vi.mock("@/server/services/audit-service", () => ({
  auditAction: {
    teamCreate: vi.fn((input) => input),
    teamUpdate: vi.fn((input) => input),
    teamDelete: vi.fn((input) => input),
    teamMemberAdd: vi.fn((input) => input),
    teamMemberRemove: vi.fn((input) => input),
    teamMemberRoleUpdate: vi.fn((input) => input),
  },
  recordAudit: mocks.recordAudit,
  userActor: (id: string) => ({ type: "user", id }),
}));

import * as projectActions from "@/server/actions/projects";
import * as teamActions from "@/server/actions/teams";
import { UNAUTHENTICATED_MESSAGE } from "@/server/auth-guard";
import { assertMayChangeMember } from "@/server/member-role-guard";

/**
 * The service is mocked here, so wire its member-change guard to the real rule
 * rather than to a mock that always agrees. The target holds no role, which is
 * the case the ownership-granting rule turns on.
 */
const realMemberChangeRule =
  (resource: "team" | "project") =>
  async (_id: string, callerRole: string, _userId: string, nextRole: string | null = null) => {
    assertMayChangeMember({ callerRole, targetRole: null, nextRole, resource });
  };

const SESSION = { user: { id: "owner_1", email: "owner@example.test" } };

/** Three string arguments cover every signature in both modules. */
const ARGS = ["team_victim", "attacker_1", "owner"] as const;

type AnyAction = (...args: unknown[]) => Promise<unknown>;

const exportsOf = (module: Record<string, unknown>): [string, AnyAction][] =>
  Object.entries(module).filter(([, value]) => typeof value === "function") as [
    string,
    AnyAction,
  ][];

const serviceCalls = () =>
  [...Object.values(mocks.teamService), ...Object.values(mocks.projectService)].flatMap(
    (spy) => spy.mock.calls
  ).length;

describe("team and project actions refuse an unauthenticated caller", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("covers every export of both modules", () => {
    // If this count drifts, a new export arrived and the cases below now cover
    // it automatically. The assertion is here so the drift is visible.
    expect(
      exportsOf(teamActions)
        .map(([name]) => name)
        .sort()
    ).toEqual([
      "addTeamMember",
      "createTeam",
      "deleteTeam",
      "removeTeamMember",
      "updateTeam",
      "updateTeamMemberRole",
    ]);
    expect(
      exportsOf(projectActions)
        .map(([name]) => name)
        .sort()
    ).toEqual([
      "addProjectMember",
      "createProject",
      "deleteProject",
      "removeProjectMember",
      "updateProject",
      "updateProjectMemberRole",
    ]);
  });

  for (const [name, action] of exportsOf(teamActions)) {
    it(`teams.${name} refuses with no session and reaches no service`, async () => {
      await expect(action(...ARGS)).rejects.toThrow(UNAUTHENTICATED_MESSAGE);
      expect(serviceCalls()).toBe(0);
    });
  }

  for (const [name, action] of exportsOf(projectActions)) {
    it(`projects.${name} refuses with no session and reaches no service`, async () => {
      await expect(action(...ARGS)).rejects.toThrow(UNAUTHENTICATED_MESSAGE);
      expect(serviceCalls()).toBe(0);
    });
  }

  it("refuses before rate limiting or validation runs", async () => {
    await expect(teamActions.deleteTeam("team_victim")).rejects.toThrow(UNAUTHENTICATED_MESSAGE);
    expect(mocks.checkLimit).not.toHaveBeenCalled();
    expect(mocks.validateOrThrow).not.toHaveBeenCalled();
  });
});

describe("team and project actions refuse a signed-in caller with no role", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue(SESSION);
    const forbidden = Object.assign(new Error("You do not have access to that team"), {
      code: "FORBIDDEN",
    });
    mocks.teamService.requireTeamRole.mockRejectedValue(forbidden);
    mocks.teamService.requireTeamMembership.mockRejectedValue(forbidden);
    mocks.projectService.requireProjectRole.mockRejectedValue(forbidden);
  });

  it("deleteTeam never reaches teamService.deleteTeam", async () => {
    await expect(teamActions.deleteTeam("team_victim")).rejects.toThrow(/do not have access/);
    expect(mocks.teamService.deleteTeam).not.toHaveBeenCalled();
  });

  it("updateTeam never reaches teamService.updateTeam", async () => {
    await expect(teamActions.updateTeam("team_victim", { name: "pwned" })).rejects.toThrow(
      /do not have access/
    );
    expect(mocks.teamService.updateTeam).not.toHaveBeenCalled();
  });

  it("addTeamMember never reaches teamService.addTeamMember", async () => {
    await expect(teamActions.addTeamMember("team_victim", "attacker_1", "owner")).rejects.toThrow(
      /do not have access/
    );
    expect(mocks.teamService.addTeamMember).not.toHaveBeenCalled();
  });

  it("updateTeamMemberRole never reaches teamService.updateTeamMemberRole", async () => {
    await expect(
      teamActions.updateTeamMemberRole("team_victim", "attacker_1", "owner")
    ).rejects.toThrow(/do not have access/);
    expect(mocks.teamService.updateTeamMemberRole).not.toHaveBeenCalled();
  });

  it("removeTeamMember never reaches teamService.removeTeamMember", async () => {
    await expect(teamActions.removeTeamMember("team_victim", "victim_1")).rejects.toThrow(
      /do not have access/
    );
    expect(mocks.teamService.removeTeamMember).not.toHaveBeenCalled();
  });

  it("deleteProject never reaches projectService.deleteProject", async () => {
    await expect(projectActions.deleteProject("project_victim")).rejects.toThrow(
      /do not have access/
    );
    expect(mocks.projectService.deleteProject).not.toHaveBeenCalled();
  });

  it("updateProject never reaches projectService.updateProject", async () => {
    await expect(projectActions.updateProject("project_victim", "pwned")).rejects.toThrow(
      /do not have access/
    );
    expect(mocks.projectService.updateProject).not.toHaveBeenCalled();
  });

  it("createProject in a team the caller does not belong to never creates", async () => {
    await expect(projectActions.createProject("New", "team_victim")).rejects.toThrow(
      /do not have access/
    );
    expect(mocks.projectService.createProject).not.toHaveBeenCalled();
  });

  it("addProjectMember never reaches projectService.addProjectMember", async () => {
    await expect(
      projectActions.addProjectMember("project_victim", "attacker_1", "owner")
    ).rejects.toThrow(/do not have access/);
    expect(mocks.projectService.addProjectMember).not.toHaveBeenCalled();
  });

  it("removeProjectMember never reaches projectService.removeProjectMember", async () => {
    await expect(projectActions.removeProjectMember("project_victim", "victim_1")).rejects.toThrow(
      /do not have access/
    );
    expect(mocks.projectService.removeProjectMember).not.toHaveBeenCalled();
  });

  it("updateProjectMemberRole never reaches projectService.updateProjectMemberRole", async () => {
    await expect(
      projectActions.updateProjectMemberRole("project_victim", "attacker_1", "owner")
    ).rejects.toThrow(/do not have access/);
    expect(mocks.projectService.updateProjectMemberRole).not.toHaveBeenCalled();
  });
});

describe("the actor comes from the session, not from an argument", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue(SESSION);
    mocks.teamService.requireTeamRole.mockResolvedValue("owner");
    mocks.teamService.requireTeamMembership.mockResolvedValue("member");
    mocks.teamService.requireMemberChangeAllowed.mockImplementation(realMemberChangeRule("team"));
    mocks.projectService.requireProjectRole.mockResolvedValue("owner");
    mocks.projectService.requireMemberChangeAllowed.mockImplementation(
      realMemberChangeRule("project")
    );
    mocks.teamService.createTeam.mockResolvedValue({ id: "team_new" });
    mocks.teamService.deleteTeam.mockResolvedValue(true);
    mocks.projectService.createProject.mockResolvedValue({ id: "project_new" });
  });

  it("createTeam owns the team to the session user", async () => {
    await teamActions.createTeam("My Team");

    expect(mocks.teamService.createTeam).toHaveBeenCalledWith("owner_1", "My Team");
  });

  it("createTeam validates the session id, not a caller-supplied one", async () => {
    await teamActions.createTeam("My Team");

    expect(mocks.validateOrThrow).toHaveBeenCalledWith(expect.anything(), {
      userId: "owner_1",
      name: "My Team",
    });
  });

  it("createProject attributes the project to the session user", async () => {
    await projectActions.createProject("My Project", "team_1");

    expect(mocks.projectService.createProject).toHaveBeenCalledWith(
      "team_1",
      "My Project",
      "owner_1"
    );
  });

  it("checks membership of the named team before creating a project in it", async () => {
    await projectActions.createProject("My Project", "team_1");

    expect(mocks.teamService.requireTeamMembership).toHaveBeenCalledWith("team_1", "owner_1");
  });

  it("rate limits on the caller, not on the team it named", async () => {
    await teamActions.deleteTeam("team_1");

    expect(mocks.checkLimit).toHaveBeenCalledWith("owner_1", "deleteTeam", expect.anything());
  });

  it("audits the real actor rather than the system actor", async () => {
    await teamActions.deleteTeam("team_1");

    expect(mocks.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({ actor: { type: "user", id: "owner_1" } })
    );
  });

  it("refuses to let an admin grant ownership", async () => {
    mocks.teamService.requireTeamRole.mockResolvedValue("admin");

    await expect(teamActions.updateTeamMemberRole("team_1", "someone", "owner")).rejects.toThrow(
      /Only a team owner can grant ownership/
    );
    expect(mocks.teamService.updateTeamMemberRole).not.toHaveBeenCalled();
  });

  it("lets an owner grant ownership", async () => {
    mocks.teamService.requireTeamRole.mockResolvedValue("owner");
    mocks.teamService.updateTeamMemberRole.mockResolvedValue({ role: "owner" });

    await expect(teamActions.updateTeamMemberRole("team_1", "someone", "owner")).resolves.toEqual({
      role: "owner",
    });
  });
});

/**
 * LAC-5489 findings 4 and 5, from the action's side. The rules themselves are
 * tested against the services in
 * `tests/unit/server/services/team-project-authorization.test.ts`; what matters
 * here is that every membership action asks, with the role the service proved,
 * and asks before it mutates.
 */
describe("membership actions ask what the caller's role permits against the target", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue(SESSION);
    mocks.teamService.requireTeamRole.mockResolvedValue("admin");
    mocks.projectService.requireProjectRole.mockResolvedValue("admin");
    // `clearAllMocks` keeps implementations, so reset these: a case below
    // rejects them, and the next case would inherit it.
    mocks.teamService.requireMemberChangeAllowed.mockResolvedValue(undefined);
    mocks.projectService.requireMemberChangeAllowed.mockResolvedValue(undefined);
  });

  it("addTeamMember passes the proved caller role and the role being granted", async () => {
    await teamActions.addTeamMember("team_1", "attacker_1", "owner");

    expect(mocks.teamService.requireMemberChangeAllowed).toHaveBeenCalledWith(
      "team_1",
      "admin",
      "attacker_1",
      "owner"
    );
  });

  it("updateTeamMemberRole passes the proved caller role and the role being granted", async () => {
    await teamActions.updateTeamMemberRole("team_1", "attacker_1", "owner");

    expect(mocks.teamService.requireMemberChangeAllowed).toHaveBeenCalledWith(
      "team_1",
      "admin",
      "attacker_1",
      "owner"
    );
  });

  it("removeTeamMember asks about the target with no role being granted", async () => {
    await teamActions.removeTeamMember("team_1", "the_owner");

    expect(mocks.teamService.requireMemberChangeAllowed).toHaveBeenCalledWith(
      "team_1",
      "admin",
      "the_owner"
    );
  });

  for (const [name, call] of [
    ["addProjectMember", () => projectActions.addProjectMember("project_1", "attacker_1", "owner")],
    [
      "updateProjectMemberRole",
      () => projectActions.updateProjectMemberRole("project_1", "attacker_1", "owner"),
    ],
    ["removeProjectMember", () => projectActions.removeProjectMember("project_1", "the_owner")],
  ] as [string, () => Promise<unknown>][]) {
    it(`projects.${name} asks before it mutates`, async () => {
      const forbidden = Object.assign(new Error("Only a project owner can grant ownership"), {
        code: "FORBIDDEN",
      });
      mocks.projectService.requireMemberChangeAllowed.mockRejectedValue(forbidden);

      await expect(call()).rejects.toThrow(/Only a project owner/);
      expect(mocks.projectService.addProjectMember).not.toHaveBeenCalled();
      expect(mocks.projectService.updateProjectMemberRole).not.toHaveBeenCalled();
      expect(mocks.projectService.removeProjectMember).not.toHaveBeenCalled();
      // The refusal lands before validation, as the session refusal does.
      expect(mocks.validateOrThrow).not.toHaveBeenCalled();
    });
  }

  for (const [name, call] of [
    ["addTeamMember", () => teamActions.addTeamMember("team_1", "attacker_1", "owner")],
    [
      "updateTeamMemberRole",
      () => teamActions.updateTeamMemberRole("team_1", "attacker_1", "owner"),
    ],
    ["removeTeamMember", () => teamActions.removeTeamMember("team_1", "the_owner")],
  ] as [string, () => Promise<unknown>][]) {
    it(`teams.${name} asks before it mutates`, async () => {
      const forbidden = Object.assign(new Error("Only a team owner can grant ownership"), {
        code: "FORBIDDEN",
      });
      mocks.teamService.requireMemberChangeAllowed.mockRejectedValue(forbidden);

      await expect(call()).rejects.toThrow(/Only a team owner/);
      expect(mocks.teamService.addTeamMember).not.toHaveBeenCalled();
      expect(mocks.teamService.updateTeamMemberRole).not.toHaveBeenCalled();
      expect(mocks.teamService.removeTeamMember).not.toHaveBeenCalled();
      expect(mocks.validateOrThrow).not.toHaveBeenCalled();
    });
  }

  it("projects member actions validate their arguments", async () => {
    await projectActions.updateProjectMemberRole("project_1", "member_1", "admin");

    expect(mocks.validateOrThrow).toHaveBeenCalledWith(expect.anything(), {
      projectId: "project_1",
      userId: "member_1",
      role: "admin",
    });
  });
});
