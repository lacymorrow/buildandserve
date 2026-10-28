import type { CollectionConfig } from "payload";
import { adminsOnly } from "../access";

export const RBAC: CollectionConfig = {
  slug: "rbac",
  admin: {
    useAsTitle: "name",
    defaultColumns: ["name", "type", "description"],
  },
  access: {
    /*
     * Not public, unlike the marketing collections next to it. These rows are
     * the authorization model itself: role and permission names, and the
     * resources and actions they cover. Nothing in the app reads this
     * collection, so no anonymous caller needs it either, and publishing it
     * only hands an attacker the shape of the permission system. The old
     * `read: () => true` here was inherited, not deliberate (LAC-5082).
     */
    read: adminsOnly,
    create: adminsOnly,
    update: adminsOnly,
    delete: adminsOnly,
  },
  fields: [
    {
      name: "name",
      type: "text",
      required: true,
    },
    {
      name: "description",
      type: "textarea",
      required: true,
    },
    {
      name: "type",
      type: "select",
      required: true,
      options: [
        { label: "Role", value: "role" },
        { label: "Permission", value: "permission" },
      ],
    },
    {
      name: "resource",
      type: "select",
      required: false,
      options: [
        { label: "Team", value: "team" },
        { label: "Project", value: "project" },
        { label: "User", value: "user" },
        { label: "API Key", value: "api_key" },
        { label: "Billing", value: "billing" },
        { label: "Settings", value: "settings" },
      ],
      admin: {
        condition: (data) => data.type === "permission",
      },
    },
    {
      name: "action",
      type: "select",
      required: false,
      options: [
        { label: "Create", value: "create" },
        { label: "Read", value: "read" },
        { label: "Update", value: "update" },
        { label: "Delete", value: "delete" },
        { label: "Manage", value: "manage" },
      ],
      admin: {
        condition: (data) => data.type === "permission",
      },
    },
    {
      name: "permissions",
      type: "relationship",
      relationTo: "rbac",
      hasMany: true,
      filterOptions: {
        type: {
          equals: "permission",
        },
      },
      admin: {
        condition: (data) => data.type === "role",
      },
    },
  ],
};
