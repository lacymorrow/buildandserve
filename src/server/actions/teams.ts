"use server";

/**
 * @fileoverview Server actions for team operations (mutations only)
 * NOTE: For read operations, use teamService directly:
 * import { teamService } from "@/server/services/team-service"
 *
 * @security Every export here goes through `withActor`, so it refuses before
 * the handler body runs when there is no session, and the handler is handed a
 * `userId` the session proved rather than one the caller sent. Nothing in this
 * file may take an actor id as an argument (LAC-5238).
 * @security A session is only half of it. Each action also asks
 * `teamService.requireTeamRole` whether the caller manages the team they named,
 * so a signed-in caller cannot delete or reshape a team they have no part in.
 * @security The membership actions also ask
 * `teamService.requireMemberChangeAllowed` what the caller's role permits
 * against this particular member, so a team admin can neither promote itself to
 * owner nor remove or demote the owner (LAC-5489).
 * @security Rate limits are keyed on the caller, not on the team, so one caller
 * cannot buy itself more attempts by naming more teams.
 */

import { revalidatePath, revalidateTag } from "next/cache";
import { withActor } from "@/server/auth-guard";
import { auditAction, recordAudit, userActor } from "@/server/services/audit-service";
import { cacheService } from "@/server/services/cache-service";
import { ErrorService } from "@/server/services/error-service";
import { metrics, metricsService } from "@/server/services/metrics-service";
import { rateLimitService, rateLimits } from "@/server/services/rate-limit-service";
import { TEAM_MANAGE_ROLES, teamService } from "@/server/services/team-service";
import { ValidationService } from "@/server/services/validation-service";
import { createTeamSchema, teamIdSchema, teamMemberSchema, updateTeamSchema } from "./schemas";

/**
 * Creates a new team and assigns the signed-in user as the owner.
 *
 * The owner is the session user. This action used to take the owner as an
 * argument, which let a caller create a team owned by any user id.
 *
 * @returns The created team with its members
 */
export const createTeam = withActor(async (actor, name: string) => {
  const userId = actor.userId;

  try {
    // Rate limiting
    await rateLimitService.checkLimit(userId, "createTeam", rateLimits.web.forms);

    // Validation
    await ValidationService.validateOrThrow(createTeamSchema, { userId, name });

    // Metrics start
    const startTime = Date.now();

    // Create team
    const team = await teamService.createTeam(userId, name);
    if (!team) {
      throw new Error("Failed to create team");
    }

    recordAudit(auditAction.teamCreate({ actor: userActor(userId), target: { id: team.id } }));

    // Metrics end
    await metricsService.recordTiming(metrics.api.latency, startTime);
    await metricsService.incrementCounter(metrics.api.requests);

    // Invalidate cache
    await cacheService.delete(`team:${team.id}`);
    await cacheService.delete(`user:${userId}:teams`);

    // Revalidate Next.js cache using tags
    revalidateTag(`user-teams-${userId}`, "max");
    revalidateTag("teams", "max");
    revalidatePath("/");

    return team;
  } catch (error) {
    await metricsService.incrementCounter(metrics.api.errors);
    throw ErrorService.handleError(error);
  }
});

/**
 * Updates a team's information.
 * @returns The updated team with its details
 */
export const updateTeam = withActor(async (actor, teamId: string, data: { name?: string }) => {
  try {
    // Rate limiting
    await rateLimitService.checkLimit(actor.userId, "updateTeam", rateLimits.web.forms);

    // Authorization: the caller has to manage this team
    await teamService.requireTeamRole(teamId, actor.userId, TEAM_MANAGE_ROLES);

    // Validation
    await ValidationService.validateOrThrow(updateTeamSchema, { teamId, ...data });

    // Metrics start
    const startTime = Date.now();

    // Update team
    const team = await teamService.updateTeam(teamId, data);

    recordAudit(
      auditAction.teamUpdate({
        actor: userActor(actor.userId),
        target: { id: teamId },
        changes:
          data.name === undefined
            ? undefined
            : { patch: [{ op: "replace", path: "/name", value: data.name }] },
      })
    );

    // Metrics end
    await metricsService.recordTiming(metrics.api.latency, startTime);
    await metricsService.incrementCounter(metrics.api.requests);

    // Invalidate cache
    await cacheService.delete(`team:${teamId}`);

    // Revalidate Next.js cache using tags
    revalidateTag("teams", "max");
    // Revalidate for all users who are members of this team
    const teamMembers = await teamService.getTeamMembers(teamId);
    for (const member of teamMembers || []) {
      revalidateTag(`user-teams-${member.userId}`, "max");
    }
    revalidatePath("/");

    return team;
  } catch (error) {
    await metricsService.incrementCounter(metrics.api.errors);
    throw ErrorService.handleError(error);
  }
});

/**
 * Deletes a team and all associated data.
 * @returns True if deleted successfully
 */
export const deleteTeam = withActor(async (actor, teamId: string) => {
  try {
    // Rate limiting
    await rateLimitService.checkLimit(actor.userId, "deleteTeam", rateLimits.web.forms);

    // Authorization: the caller has to manage this team
    await teamService.requireTeamRole(teamId, actor.userId, TEAM_MANAGE_ROLES);

    // Validation
    await ValidationService.validateOrThrow(teamIdSchema, { teamId });

    // Get team members before deletion for cache invalidation
    const teamMembers = await teamService.getTeamMembers(teamId);

    // Metrics start
    const startTime = Date.now();

    // Delete team
    const success = await teamService.deleteTeam(teamId);

    if (success) {
      recordAudit(
        auditAction.teamDelete({ actor: userActor(actor.userId), target: { id: teamId } })
      );
    }

    // Metrics end
    await metricsService.recordTiming(metrics.api.latency, startTime);
    await metricsService.incrementCounter(metrics.api.requests);

    // Invalidate cache
    await cacheService.delete(`team:${teamId}`);

    // Revalidate Next.js cache using tags
    revalidateTag("teams", "max");
    // Revalidate for all users who were members of this team
    for (const member of teamMembers || []) {
      revalidateTag(`user-teams-${member.userId}`, "max");
    }
    revalidatePath("/");

    return success;
  } catch (error) {
    await metricsService.incrementCounter(metrics.api.errors);
    throw ErrorService.handleError(error);
  }
});

/**
 * Adds a member to a team.
 *
 * `userId` is the member being added, not the caller. Unauthenticated, this
 * used to be the quiet half of LAC-5238: anyone could add their own account to
 * any team at owner role and keep legitimate-looking access.
 *
 * @returns The created team member
 */
export const addTeamMember = withActor(
  async (actor, teamId: string, userId: string, role: string) => {
    try {
      // Rate limiting
      await rateLimitService.checkLimit(actor.userId, "addTeamMember", rateLimits.web.forms);

      // Authorization: the caller has to manage this team
      const callerRole = await teamService.requireTeamRole(teamId, actor.userId, TEAM_MANAGE_ROLES);
      await teamService.requireMemberChangeAllowed(teamId, callerRole, userId, role);

      // Validation
      await ValidationService.validateOrThrow(teamMemberSchema, {
        teamId,
        userId,
        role,
      });

      // Metrics start
      const startTime = Date.now();

      // Add member
      const member = await teamService.addTeamMember(teamId, userId, role);

      recordAudit(
        auditAction.teamMemberAdd({
          actor: userActor(actor.userId),
          target: { id: teamId },
          changes: { patch: [{ op: "add", path: `/members/${userId}`, value: { role } }] },
        })
      );

      // Metrics end
      await metricsService.recordTiming(metrics.api.latency, startTime);
      await metricsService.incrementCounter(metrics.api.requests);

      // Invalidate cache
      await cacheService.delete(`team:${teamId}:members`);
      await cacheService.delete(`user:${userId}:teams`);

      revalidatePath("/");
      return member;
    } catch (error) {
      await metricsService.incrementCounter(metrics.api.errors);
      throw ErrorService.handleError(error);
    }
  }
);

/**
 * Removes a member from a team.
 * @returns True if removed successfully
 */
export const removeTeamMember = withActor(async (actor, teamId: string, userId: string) => {
  try {
    // Rate limiting
    await rateLimitService.checkLimit(actor.userId, "removeTeamMember", rateLimits.web.forms);

    // Authorization: the caller has to manage this team, and may not remove a
    // member who outranks it
    const callerRole = await teamService.requireTeamRole(teamId, actor.userId, TEAM_MANAGE_ROLES);
    await teamService.requireMemberChangeAllowed(teamId, callerRole, userId);

    // Validation
    await ValidationService.validateOrThrow(teamMemberSchema, {
      teamId,
      userId,
      role: "member", // Role is required by schema but not needed for removal
    });

    // Metrics start
    const startTime = Date.now();

    // Remove member
    const success = await teamService.removeTeamMember(teamId, userId);

    if (success) {
      recordAudit(
        auditAction.teamMemberRemove({
          actor: userActor(actor.userId),
          target: { id: teamId },
          changes: { patch: [{ op: "remove", path: `/members/${userId}` }] },
        })
      );
    }

    // Metrics end
    await metricsService.recordTiming(metrics.api.latency, startTime);
    await metricsService.incrementCounter(metrics.api.requests);

    // Invalidate cache
    await cacheService.delete(`team:${teamId}:members`);
    await cacheService.delete(`user:${userId}:teams`);

    // Revalidate Next.js cache using tags
    revalidateTag(`user-teams-${userId}`, "max");
    revalidateTag("teams", "max");
    revalidatePath("/");

    return success;
  } catch (error) {
    await metricsService.incrementCounter(metrics.api.errors);
    throw ErrorService.handleError(error);
  }
});

/**
 * Updates a team member's role.
 * @returns The updated team member
 */
export const updateTeamMemberRole = withActor(
  async (actor, teamId: string, userId: string, role: string) => {
    try {
      // Rate limiting
      await rateLimitService.checkLimit(actor.userId, "updateTeamMemberRole", rateLimits.web.forms);

      // Authorization: the caller has to manage this team
      const callerRole = await teamService.requireTeamRole(teamId, actor.userId, TEAM_MANAGE_ROLES);
      await teamService.requireMemberChangeAllowed(teamId, callerRole, userId, role);

      // Validation
      await ValidationService.validateOrThrow(teamMemberSchema, {
        teamId,
        userId,
        role,
      });

      // Metrics start
      const startTime = Date.now();

      // Update member role
      const member = await teamService.updateTeamMemberRole(teamId, userId, role);

      recordAudit(
        auditAction.teamMemberRoleUpdate({
          actor: userActor(actor.userId),
          target: { id: teamId },
          changes: { patch: [{ op: "replace", path: `/members/${userId}/role`, value: role }] },
        })
      );

      // Metrics end
      await metricsService.recordTiming(metrics.api.latency, startTime);
      await metricsService.incrementCounter(metrics.api.requests);

      // Invalidate cache
      await cacheService.delete(`team:${teamId}:members`);

      revalidatePath("/");
      return member;
    } catch (error) {
      await metricsService.incrementCounter(metrics.api.errors);
      throw ErrorService.handleError(error);
    }
  }
);
