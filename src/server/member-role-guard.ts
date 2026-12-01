/**
 * The one rule about who may change whose role, for teams and for projects.
 *
 * This exists because the rule was written once, in `src/server/actions/teams.ts`,
 * and the project actions never got it. A team admin could not promote itself to
 * owner, but a project admin could, and could also delete the owner's row
 * outright. Two copies of a rule is how one of them goes missing (LAC-5489), so
 * both action files call this module and neither states the rule itself.
 *
 * It is a pure function over two role strings on purpose. Reading the target's
 * current role is a database question and lives in the service that owns the
 * membership table; deciding what the two roles permit is not, and so is
 * testable without a database.
 */

import { ErrorService } from "@/server/services/error-service";

/**
 * How team and project roles rank against each other.
 *
 * An unlisted role ranks below every listed one. `requireTeamRole` and
 * `requireProjectRole` both gate on an explicit allow-list rather than on this
 * rank, so a role nobody planned for cannot rank its way into managing
 * anything; the rank only orders the roles that are already allowed.
 */
const MEMBER_ROLE_RANK: Record<string, number> = {
  owner: 3,
  admin: 2,
  member: 1,
};

/** The rank of a role, where an unknown or absent role ranks 0. */
export const memberRoleRank = (role: string | null | undefined): number =>
  role ? (MEMBER_ROLE_RANK[role] ?? 0) : 0;

export interface MemberChange {
  /** The caller's role, as the service resolved it. Never from an argument. */
  callerRole: string;
  /** The target's current role, or null when they hold no membership yet. */
  targetRole: string | null;
  /** The role being granted, or null when the target is being removed. */
  nextRole: string | null;
  /** Names the thing in the refusal message: "team" or "project". */
  resource: "team" | "project";
}

/**
 * Asserts that `callerRole` may move a member from `targetRole` to `nextRole`.
 * Throws a `FORBIDDEN` AppError otherwise.
 *
 * Two rules, both about ownership:
 *
 * 1. Only an owner may grant ownership, so an admin cannot promote itself.
 * 2. Only an owner may remove or demote an owner. An admin that could delete
 *    the owner's membership row would be left the sole manager, which is the
 *    owner losing access by another route.
 *
 * An owner acting on itself is allowed through. A sole owner can still demote
 * or remove itself and leave the team unmanaged; that is availability rather
 * than access control, and it is tracked separately (LAC-5487 question 5).
 */
export const assertMayChangeMember = ({
  callerRole,
  targetRole,
  nextRole,
  resource,
}: MemberChange): void => {
  if (nextRole === "owner" && callerRole !== "owner") {
    throw ErrorService.createError("FORBIDDEN", `Only a ${resource} owner can grant ownership`);
  }

  if (targetRole === "owner" && callerRole !== "owner") {
    throw ErrorService.createError(
      "FORBIDDEN",
      `Only a ${resource} owner can remove or demote the owner`
    );
  }
};
