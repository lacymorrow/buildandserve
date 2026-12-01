import type { Access, FieldAccess } from "payload";

/*
 * Shared access control for Payload collections.
 *
 * Payload's default for `create`, `update` and `delete` is "any authenticated
 * user", and credentials registration gives every signup a Payload user. Left
 * alone, that handed the whole CMS to anyone who could reach the sign-up form
 * (LAC-5082). These helpers make the admin signal explicit: the `role` field on
 * the Payload `users` collection, which only an existing admin can write.
 *
 * Server-side code that talks to Payload through the Local API
 * (`payload.create`, `payload.update`, ...) defaults to `overrideAccess: true`,
 * so seeding, credentials registration and the Vercel deployment recorder are
 * unaffected by anything here. These functions gate the admin panel and the
 * `/cms-api` REST and GraphQL surfaces, which is where untrusted callers are.
 */

interface MaybePayloadUser {
  collection?: string;
  role?: unknown;
}

/** The one admin signal for the Payload panel and every collection it fronts. */
export const isPayloadAdmin = (user: unknown): boolean => {
  if (!user || typeof user !== "object") {
    return false;
  }

  const candidate = user as MaybePayloadUser;

  /*
   * Check the collection as well as the role. A second auth collection added
   * later must not inherit the CMS just by happening to carry a `role` field.
   */
  return candidate.collection === "users" && candidate.role === "admin";
};

/** Public read, for content the marketing site renders to anonymous visitors. */
export const anyone: Access = () => true;

/** Write access for every collection except `users`. */
export const adminsOnly: Access = ({ req }) => isPayloadAdmin(req.user);

/** Field-level twin of `adminsOnly`, so a user cannot grant themselves a role. */
export const adminsOnlyField: FieldAccess = ({ req }) => isPayloadAdmin(req.user);

/**
 * Admins see every user; everyone else sees only their own record. Returned as
 * a query constraint rather than a boolean so list views, REST and GraphQL all
 * narrow the same way instead of returning the whole collection.
 */
export const adminsOrSelf: Access = ({ req }) => {
  if (isPayloadAdmin(req.user)) {
    return true;
  }

  const id = req.user?.id;
  if (!id) {
    return false;
  }

  return { id: { equals: id } };
};
