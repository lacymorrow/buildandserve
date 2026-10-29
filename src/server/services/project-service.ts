import { and, eq } from "drizzle-orm";
import { LocalProjectStorage } from "@/lib/local-storage/project-storage";
import { logger } from "@/lib/logger";
import { db } from "@/server/db";
import { PUBLIC_USER_COLUMNS } from "@/server/db/public-user-columns";
import { projectMembers, projects, teamMembers, teams } from "@/server/db/schema";
import { assertMayChangeMember, memberRoleRank } from "@/server/member-role-guard";
import { BaseService } from "./base-service";
import { ErrorService } from "./error-service";
import { TEAM_MANAGE_ROLES, teamService } from "./team-service";

/**
 * Project roles that may rename or delete a project and manage its membership.
 * `createProject` seats the creator as `owner`.
 */
export const PROJECT_MANAGE_ROLES = ["owner", "admin"] as const;

export class ProjectService extends BaseService<typeof projects> {
  constructor() {
    super({
      table: projects,
      idField: "id",
      softDelete: true,
    });
  }

  /**
   * Creates a new project under a team and assigns the creator as the owner.
   * @param teamId - The ID of the team.
   * @param projectName - The name of the project.
   * @param creatorUserId - The ID of the user creating the project.
   * @returns The created project with its members, or undefined if db is not available.
   */
  async createProject(teamId: string, projectName: string, creatorUserId: string) {
    if (!db) {
      return LocalProjectStorage.createProject(teamId, projectName, creatorUserId);
    }
    const projectId = crypto.randomUUID();

    // Resolve placeholder or invalid team identifiers to a real team id
    let effectiveTeamId = teamId;
    try {
      // If the incoming teamId is a placeholder (e.g., "personal") or empty, map to user's personal team
      if (!effectiveTeamId || effectiveTeamId === "personal") {
        const personalTeam = await teamService.getPersonalTeam(creatorUserId);
        effectiveTeamId = personalTeam?.id ?? effectiveTeamId;
      }

      // If still not resolvable, or the team does not exist, attempt to ensure a personal team
      if (effectiveTeamId) {
        const existingTeam = await db.query.teams.findFirst({
          where: eq(teams.id, effectiveTeamId),
        });
        if (!existingTeam) {
          const ensuredPersonalTeam = await teamService.ensureOnePersonalTeam(creatorUserId);
          effectiveTeamId = (ensuredPersonalTeam as any)?.id ?? effectiveTeamId;
        }
      } else {
        const ensuredPersonalTeam = await teamService.ensureOnePersonalTeam(creatorUserId);
        effectiveTeamId = (ensuredPersonalTeam as any)?.id ?? effectiveTeamId;
      }
    } catch {
      // Best-effort mapping; fall through with original value if anything fails
    }

    // Use optional chaining for the transaction
    const transactionResult = await db?.transaction(async (tx) => {
      await tx.insert(projects).values({
        id: projectId,
        name: projectName,
        teamId: effectiveTeamId,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      await tx.insert(projectMembers).values({
        id: crypto.randomUUID(),
        projectId: projectId,
        userId: creatorUserId,
        role: "owner",
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      // Indicate success within the transaction callback
      return true;
    });

    // If transaction didn't run or failed (db undefined), return undefined
    if (!transactionResult) {
      return undefined;
    }

    // Use optional chaining for the subsequent query
    const project = await db?.query.projects.findFirst({
      where: eq(projects.id, projectId),
      with: {
        members: {
          with: {
            user: { columns: PUBLIC_USER_COLUMNS },
          },
        },
        team: true,
      },
    });

    // If project is not found (or db was undefined), throw error as before
    // (or return undefined if that's preferred behaviour when creation seemingly succeeded but fetch failed)
    if (!project) {
      throw new Error("Failed to retrieve project after creation");
    }

    return project;
  }

  /**
   * Retrieves all projects associated with a team.
   * @param teamId - The ID of the team.
   * @returns A list of projects with their details, or undefined if db is not available.
   */
  async getTeamProjects(teamId: string) {
    if (!db) {
      return LocalProjectStorage.getTeamProjects(teamId);
    }
    // Use optional chaining and default to empty array if db is undefined
    return db?.query.projects.findMany({
      where: eq(projects.teamId, teamId),
      with: {
        members: {
          with: {
            user: { columns: PUBLIC_USER_COLUMNS },
          },
        },
        team: true,
      },
    });
  }

  /**
   * Checks whether a user belongs to a team.
   *
   * Callers must run this before reading anything scoped to a `teamId` that
   * arrived from the client, otherwise any signed-in user can enumerate any
   * team by guessing ids.
   *
   * Fails closed when no database is configured: nothing can prove membership
   * then, and the local-storage fallback used elsewhere in this service is
   * window-gated, so it reads back empty on the server regardless.
   *
   * @param userId - The ID of the user.
   * @param teamId - The ID of the team.
   * @returns True if the user is a member of the team, otherwise false.
   */
  async userHasAccessToTeam(userId: string, teamId: string): Promise<boolean> {
    if (!db) {
      return false;
    }
    const teamMember = await db.query.teamMembers.findFirst({
      where: and(eq(teamMembers.userId, userId), eq(teamMembers.teamId, teamId)),
    });

    return !!teamMember;
  }

  /**
   * Checks if a user has access to a specific project.
   * @param userId - The ID of the user.
   * @param projectId - The ID of the project.
   * @returns True if the user has access, otherwise false.
   */
  async userHasAccessToProject(userId: string, projectId: string): Promise<boolean> {
    if (!db) {
      return LocalProjectStorage.userHasAccessToProject(userId, projectId);
    }
    const projectMember = await db?.query.projectMembers.findFirst({
      where: and(eq(projectMembers.userId, userId), eq(projectMembers.projectId, projectId)),
    });

    // Double negation handles undefined safely (!!undefined === false)
    return !!projectMember;
  }

  /**
   * The caller's role on a project, and where it came from.
   *
   * Two sources can grant a role: a project member row, and owning or
   * administering the project's team. `createProject` only seats the creator,
   * so without the team source a team owner would be locked out of a project
   * someone else in their team created.
   *
   * The higher of the two wins, which is not the same as the project row
   * winning. Resolving the project row first made a team owner who also held a
   * plain project `member` row manage less than a team owner with no row at
   * all, so a project admin could lock the team owner out of a project by
   * adding them to it (LAC-5489). A tie resolves to `via: "project"`, since
   * that is the more specific grant.
   */
  async getProjectRole(
    projectId: string,
    userId: string
  ): Promise<{ role: string; via: "project" | "team" } | null> {
    if (!db) {
      return null;
    }

    const membership = await db.query.projectMembers.findFirst({
      where: and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)),
    });

    const project = await db.query.projects.findFirst({
      where: eq(projects.id, projectId),
    });

    const teamRole = project?.teamId ? await teamService.getTeamRole(project.teamId, userId) : null;
    // A plain team member inherits nothing: the team grants a project role only
    // at the roles that manage the team.
    const inherited =
      teamRole && (TEAM_MANAGE_ROLES as readonly string[]).includes(teamRole) ? teamRole : null;

    if (membership && memberRoleRank(membership.role) >= memberRoleRank(inherited)) {
      return { role: membership.role, via: "project" };
    }

    return inherited ? { role: inherited, via: "team" } : null;
  }

  /**
   * Asserts that a caller already holding `callerRole` on `projectId` may set
   * `targetUserId`'s role to `nextRole`, or remove them when `nextRole` is
   * null. Throws a `FORBIDDEN` AppError otherwise.
   *
   * Call this after `requireProjectRole`, never instead of it. The target's
   * role is resolved the same way the caller's is, so a team owner holding a
   * plain project row is still protected as an owner.
   */
  async requireMemberChangeAllowed(
    projectId: string,
    callerRole: string,
    targetUserId: string,
    nextRole: string | null = null
  ): Promise<void> {
    const resolved = await this.getProjectRole(projectId, targetUserId);

    assertMayChangeMember({
      callerRole,
      targetRole: resolved?.role ?? null,
      nextRole,
      resource: "project",
    });
  }

  /**
   * Asserts that `userId` may act on `projectId` at one of `allowedRoles`, and
   * returns the role. Throws a `FORBIDDEN` AppError otherwise.
   *
   * Fails closed with no database, for the same reason `requireTeamRole` does:
   * the local-storage fallbacks in this file are per-request and cannot answer
   * an authorization question about a real caller (LAC-5238).
   */
  async requireProjectRole(
    projectId: string,
    userId: string,
    allowedRoles: readonly string[] = PROJECT_MANAGE_ROLES
  ): Promise<string> {
    const resolved = await this.getProjectRole(projectId, userId);

    if (!resolved || !allowedRoles.includes(resolved.role)) {
      logger.warn("Refused a project mutation for a caller without the role", {
        projectId,
        userId,
        role: resolved?.role ?? null,
        allowedRoles,
      });
      // One refusal for missing project, non-member and under-privileged
      // member alike, so the message is not a membership oracle.
      throw ErrorService.createError("FORBIDDEN", "You do not have access to that project");
    }

    return resolved.role;
  }

  /**
   * Updates a project's information.
   * @param projectId - The ID of the project to update.
   * @param projectName - The new name for the project.
   * @returns The updated project with its details, or null/undefined.
   */
  async updateProject(projectId: string, projectName: string) {
    if (!db) {
      return LocalProjectStorage.updateProject(projectId, projectName);
    }
    // Assuming `this.update` handles potential db issues internally or uses BaseService logic
    const updatedBase = await this.update(projectId, { name: projectName });

    // If the base update failed (e.g., db unavailable in BaseService), return null
    if (!updatedBase) {
      return null;
    }

    // Fetch the updated project with relations
    return db?.query.projects.findFirst({
      where: eq(projects.id, projectId),
      with: {
        members: {
          with: {
            user: { columns: PUBLIC_USER_COLUMNS },
          },
        },
        team: true,
      },
    });
  }

  /**
   * Deletes a project and all associated data.
   * @param projectId - The ID of the project to delete.
   * @returns True if the transaction was attempted, false if db was undefined.
   */
  async deleteProject(projectId: string): Promise<boolean> {
    if (!db) {
      return LocalProjectStorage.deleteProject(projectId);
    }
    const transactionResult = await db?.transaction(async (tx) => {
      // Delete project members first due to foreign key constraint
      await tx.delete(projectMembers).where(eq(projectMembers.projectId, projectId));
      // Delete the project
      await tx.delete(projects).where(eq(projects.id, projectId));
      return true; // Indicate success
    });

    // Return true if the transaction ran (even if it failed inside), false if db was undefined
    return !!transactionResult;
  }

  /**
   * Adds a member to a project.
   * @param projectId - The ID of the project.
   * @param userId - The ID of the user to add.
   * @param role - The role to assign to the user.
   * @returns The created project member, or undefined if db is not available.
   */
  async addProjectMember(projectId: string, userId: string, role: string) {
    if (!db) {
      return LocalProjectStorage.addProjectMember(projectId, userId, role);
    }
    // Use optional chaining and default to empty array for destructuring
    const [member] =
      (await db
        ?.insert(projectMembers)
        .values({
          id: crypto.randomUUID(),
          projectId,
          userId,
          role,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning()) || []; // Fallback to empty array

    return member; // Returns the member or undefined
  }

  /**
   * Removes a member from a project.
   * @param projectId - The ID of the project.
   * @param userId - The ID of the user to remove.
   * @returns True if removed successfully, false otherwise (or if db unavailable).
   */
  async removeProjectMember(projectId: string, userId: string) {
    if (!db) {
      return LocalProjectStorage.removeProjectMember(projectId, userId);
    }
    // Use optional chaining and default to empty array for destructuring
    const [member] =
      (await db
        ?.delete(projectMembers)
        .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)))
        .returning()) || []; // Fallback to empty array

    return !!member; // Returns true if member was returned, false otherwise
  }

  /**
   * Updates a project member's role.
   * @param projectId - The ID of the project.
   * @param userId - The ID of the user.
   * @param role - The new role to assign.
   * @returns The updated project member, or undefined if db unavailable or member not found.
   */
  async updateProjectMemberRole(projectId: string, userId: string, role: string) {
    if (!db) {
      return LocalProjectStorage.updateProjectMemberRole(projectId, userId, role);
    }
    // Use optional chaining and default to empty array for destructuring
    const [member] =
      (await db
        ?.update(projectMembers)
        .set({
          role,
          updatedAt: new Date(),
        })
        .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)))
        .returning()) || []; // Fallback to empty array

    return member; // Returns the member or undefined
  }

  /**
   * Gets all members of a project.
   * @param projectId - The ID of the project.
   * @returns The project members with their user details, or undefined if db is not available.
   */
  async getProjectMembers(projectId: string) {
    if (!db) {
      return LocalProjectStorage.getProjectMembers(projectId);
    }
    // Use optional chaining
    return db?.query.projectMembers.findMany({
      where: eq(projectMembers.projectId, projectId),
      with: {
        user: { columns: PUBLIC_USER_COLUMNS },
      },
    });
  }
}

// Export a singleton instance
export const projectService = new ProjectService();
