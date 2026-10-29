/**
 * @fileoverview Server actions for project operations (mutations only)
 * NOTE: For read operations, use projectService directly:
 * import { projectService } from "@/server/services/project-service"
 *
 * @security Every export here goes through `withActor`, so it refuses before
 * the handler body runs when there is no session, and the handler is handed a
 * `userId` the session proved rather than one the caller sent. Nothing in this
 * file may take an actor id as an argument (LAC-5238).
 * @security A session is only half of it. Each action also asks the service for
 * a membership and role check against the project or team it was handed, so a
 * signed-in caller cannot reach a project they have no part in.
 * @security The membership actions also ask
 * `projectService.requireMemberChangeAllowed` what the caller's role permits
 * against this particular member, so a project admin can neither promote
 * itself to owner nor remove the owner (LAC-5489).
 */

"use server";

import { revalidatePath } from "next/cache";
import { withActor } from "@/server/auth-guard";
import { PROJECT_MANAGE_ROLES, projectService } from "@/server/services/project-service";
import { teamService } from "@/server/services/team-service";
import { ValidationService } from "@/server/services/validation-service";
import { projectMemberSchema } from "./schemas";

/**
 * Creates a new project under a team and seats the signed-in user as its owner.
 *
 * The owner is the session user. This action used to take the owner as an
 * argument and attribute the project to whoever the caller named.
 *
 * @returns The created project with its members
 */
export const createProject = withActor(async (actor, name: string, teamId: string) => {
  // Any member of the team may create a project in it; a non-member may not.
  await teamService.requireTeamMembership(teamId, actor.userId);

  const project = await projectService.createProject(teamId, name, actor.userId);
  revalidatePath("/");
  return project;
});

/**
 * Updates a project's information.
 * @returns The updated project with its members
 */
export const updateProject = withActor(async (actor, projectId: string, name: string) => {
  await projectService.requireProjectRole(projectId, actor.userId, PROJECT_MANAGE_ROLES);

  const project = await projectService.updateProject(projectId, name);
  revalidatePath("/");
  return project;
});

/**
 * Deletes a project and all associated data.
 * @returns True if deleted successfully
 */
export const deleteProject = withActor(async (actor, projectId: string) => {
  await projectService.requireProjectRole(projectId, actor.userId, PROJECT_MANAGE_ROLES);

  const success = await projectService.deleteProject(projectId);
  revalidatePath("/");
  return success;
});

/**
 * Adds a member to a project.
 *
 * `userId` is the member being added, not the caller. The caller is the session
 * user and has to already manage the project.
 *
 * @returns The created project member
 */
export const addProjectMember = withActor(
  async (actor, projectId: string, userId: string, role: string) => {
    const callerRole = await projectService.requireProjectRole(
      projectId,
      actor.userId,
      PROJECT_MANAGE_ROLES
    );
    await projectService.requireMemberChangeAllowed(projectId, callerRole, userId, role);

    await ValidationService.validateOrThrow(projectMemberSchema, { projectId, userId, role });

    const member = await projectService.addProjectMember(projectId, userId, role);
    revalidatePath("/");
    return member;
  }
);

/**
 * Removes a member from a project.
 * @returns True if removed successfully
 */
export const removeProjectMember = withActor(async (actor, projectId: string, userId: string) => {
  const callerRole = await projectService.requireProjectRole(
    projectId,
    actor.userId,
    PROJECT_MANAGE_ROLES
  );
  await projectService.requireMemberChangeAllowed(projectId, callerRole, userId);

  // `role` is required by the schema and unused by a removal, as in `removeTeamMember`.
  await ValidationService.validateOrThrow(projectMemberSchema, {
    projectId,
    userId,
    role: "member",
  });

  const success = await projectService.removeProjectMember(projectId, userId);
  revalidatePath("/");
  return success;
});

/**
 * Updates a project member's role.
 * @returns The updated project member
 */
export const updateProjectMemberRole = withActor(
  async (actor, projectId: string, userId: string, role: string) => {
    const callerRole = await projectService.requireProjectRole(
      projectId,
      actor.userId,
      PROJECT_MANAGE_ROLES
    );
    await projectService.requireMemberChangeAllowed(projectId, callerRole, userId, role);

    await ValidationService.validateOrThrow(projectMemberSchema, { projectId, userId, role });

    const member = await projectService.updateProjectMemberRole(projectId, userId, role);
    revalidatePath("/");
    return member;
  }
);
