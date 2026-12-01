/**
 * Server-side identity guard for server actions.
 *
 * A server action is reachable by anyone who can POST its action id, and the
 * ids are in the public client bundle. Team and project mutations used to take
 * the team id, the project id and the acting user id as plain arguments and
 * never read the session, so an unauthenticated caller could delete any team,
 * rename any project, or add their own account to someone else's team at owner
 * role. The pages above them gated on `useSession()` in the browser, which is a
 * hint and not a gate (LAC-5238).
 *
 * This module is the counterpart to `@/server/feature-guard`. The feature guard
 * decides whether an action exists for this install; this one decides who is
 * calling it. Two rules make the bug unrepeatable rather than fixed:
 *
 * 1. The actor comes from the session, never from an argument. `withActor`
 *    hands the handler a trusted `userId` as its first parameter, so the
 *    client-facing signature has no slot for one. An action cannot read an
 *    actor id off the wire because there is no actor id on the wire.
 *
 * 2. Refusal happens before the handler body runs, so nothing the handler does
 *    can run first. LAC-5048 passed its own tests against an action that
 *    charged a card and refused afterwards; a gate that wraps is not a gate
 *    that is called somewhere inside.
 *
 * Authentication is all this module does. Proving who is calling says nothing
 * about whether they belong to the team they named, so every wrapped action
 * still has to ask the service for a membership and role check against the
 * target id. See `teamService.requireTeamRole` and
 * `projectService.requireProjectRole`.
 */

// A client import would read an empty session and refuse every call. Make that
// a build error rather than a runtime surprise.
import "server-only";

import { logger } from "@/lib/logger";
import { auth } from "@/server/auth";
import { ErrorService } from "@/server/services/error-service";

/**
 * What an unauthenticated caller sees. It names no resource and no reason: some
 * of these refusals are reachable with no session at all, and whether a given
 * team id exists is not something to hand out at the door.
 */
export const UNAUTHENTICATED_MESSAGE = "You must be signed in to do that.";

/** The caller, as the server resolved them. Never constructed from an argument. */
export interface Actor {
  readonly userId: string;
  readonly email: string | null;
}

/**
 * The signed-in caller, or a thrown `UNAUTHORIZED` AppError.
 *
 * `auth()` is called without `protect`, deliberately. `auth({ protect: true })`
 * answers by redirecting, which is the right answer for a page and the wrong
 * one for an action: the caller gets a redirect they never follow instead of a
 * refusal their error handler understands.
 */
export const requireActor = async (): Promise<Actor> => {
  const session = await auth();
  const userId = session?.user?.id;

  if (!userId) {
    logger.warn("Refused a server action with no session");
    ErrorService.throwUnauthorized(UNAUTHENTICATED_MESSAGE);
  }

  return { userId, email: session?.user?.email ?? null };
};

/**
 * Wraps an action so it only ever runs with a trusted actor.
 *
 * ```ts
 * export const deleteTeam = withActor(async (actor, teamId: string) => {
 *   await teamService.requireTeamRole(teamId, actor.userId, TEAM_MANAGE_ROLES);
 *   ...
 * });
 * ```
 *
 * The exported function's parameters are the handler's minus the leading
 * `actor`, so the action id a client can POST carries only resource arguments.
 */
export const withActor = <TArgs extends unknown[], TResult>(
  handler: (actor: Actor, ...args: TArgs) => Promise<TResult>
) => {
  return async (...args: TArgs): Promise<TResult> => {
    const actor = await requireActor();
    return handler(actor, ...args);
  };
};
