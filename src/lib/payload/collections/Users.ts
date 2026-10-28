import type { CollectionConfig } from "payload";
import { adminsOnly, adminsOnlyField, adminsOrSelf, isPayloadAdmin } from "../access";

export const Users: CollectionConfig = {
  slug: "users",
  admin: {
    useAsTitle: "email",
    defaultColumns: ["email", "role", "updatedAt"],
  },
  auth: true,
  access: {
    /*
     * Who may open /cms at all. Without this, Payload falls back to "any user
     * on the admin collection", and credentials registration puts every signup
     * in that collection.
     */
    admin: ({ req }) => isPayloadAdmin(req.user),
    read: adminsOrSelf,
    create: adminsOnly,
    update: adminsOrSelf,
    delete: adminsOnly,
    unlock: adminsOnly,
  },
  fields: [
    // Email, password and the auth fields are added by `auth: true`.
    {
      name: "role",
      type: "select",
      /*
       * Payload only calls this when the incoming data left `role` out, and
       * the only path that leaves it out is Payload's own create-first-user
       * screen: every application path names a role explicitly. So an empty
       * collection here means this really is the install's first admin, and a
       * public sign-up can never take that slot by racing to be first.
       *
       * Not `required`, either: rows that predate this field read back as
       * null, and `isPayloadAdmin` treats null as "not an admin", so an
       * existing deployment fails closed instead of failing to load.
       */
      defaultValue: async ({ req }) => {
        const { totalDocs } = await req.payload.count({
          collection: "users",
          overrideAccess: true,
          req,
        });

        return totalDocs === 0 ? "admin" : "user";
      },
      options: [
        { label: "User", value: "user" },
        { label: "Admin", value: "admin" },
      ],
      access: {
        create: adminsOnlyField,
        update: adminsOnlyField,
      },
      admin: {
        description:
          "Admins can open the CMS and write every collection. Everyone else is read-only and cannot sign in here.",
      },
    },
  ],
};
