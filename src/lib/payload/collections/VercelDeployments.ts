import type { CollectionConfig } from "payload";
import { adminsOnly } from "../access";

/**
 * Collection to store Vercel deployment details captured after
 * a user deploys a starter kit (e.g., Bones) via the Vercel integration.
 *
 * This helps track deployments initiated through our platform.
 */
export const VercelDeployments: CollectionConfig = {
  slug: "vercel-deployments",
  admin: {
    useAsTitle: "projectName",
    description: "Stores details of Vercel deployments initiated via Shipkit.",
    defaultColumns: ["projectName", "deploymentUrl", "repositoryUrl", "createdAt"],
    group: "Integrations", // Group under an 'Integrations' section in Payload admin UI
  },
  access: {
    /*
     * Rows land here from `recordVercelDeployment` on the server, which goes
     * through the Local API and bypasses access control. Nothing needs to
     * write over HTTP, so nothing may: the old `create: () => true` let any
     * anonymous caller forge deployment records.
     */
    read: adminsOnly,
    create: adminsOnly,
    update: () => false,
    delete: () => false,
  },
  fields: [
    {
      name: "teamId",
      type: "text",
      label: "Vercel Team ID",
      admin: {
        readOnly: true,
      },
    },
    {
      name: "projectId",
      type: "text",
      label: "Vercel Project ID",
      required: true,
      index: true, // Index for faster lookups if needed
      admin: {
        readOnly: true,
      },
    },
    {
      name: "deploymentId",
      type: "text",
      label: "Vercel Deployment ID",
      required: true,
      index: true, // Index for faster lookups
      admin: {
        readOnly: true,
      },
    },
    {
      name: "deploymentDashboardUrl",
      type: "text",
      label: "Deployment Dashboard URL",
      admin: {
        readOnly: true,
      },
    },
    {
      name: "deploymentUrl",
      type: "text",
      label: "Deployment URL",
      admin: {
        readOnly: true,
      },
    },
    {
      name: "productionDeployHookUrl",
      type: "text",
      label: "Production Deploy Hook URL",
      admin: {
        readOnly: true,
      },
    },
    {
      name: "projectDashboardUrl",
      type: "text",
      label: "Project Dashboard URL",
      admin: {
        readOnly: true,
      },
    },
    {
      name: "projectName",
      type: "text",
      label: "Project Name",
      required: true,
      admin: {
        readOnly: true,
      },
    },
    {
      name: "repositoryUrl",
      type: "text",
      label: "Repository URL",
      admin: {
        readOnly: true,
      },
    },
    // Timestamps are added automatically by Payload
  ],
  timestamps: true, // Enable createdAt and updatedAt fields
};
