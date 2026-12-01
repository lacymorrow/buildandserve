import type { CollectionConfig } from "payload";
import { buildTimeFeatures } from "@/config/features-config";
import { adminsOnly, anyone } from "../access";

export const Media: CollectionConfig = {
  slug: "media",
  access: {
    // Uploads are served to anonymous visitors by URL.
    read: anyone,
    create: adminsOnly,
    update: adminsOnly,
    delete: adminsOnly,
  },
  fields: [
    {
      name: "alt",
      type: "text",
      required: true,
    },
  ],
  upload: process.env.NODE_ENV !== "production" || buildTimeFeatures.FILE_UPLOAD_ENABLED,
};
