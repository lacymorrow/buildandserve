import type { CollectionConfig } from "payload";
import { adminsOnly, anyone } from "../access";

export const Testimonials: CollectionConfig = {
  slug: "testimonials",
  admin: {
    useAsTitle: "name",
    defaultColumns: ["name", "company", "verified"],
  },
  access: {
    // Public content: the marketing site reads this anonymously.
    read: anyone,
    create: adminsOnly,
    update: adminsOnly,
    delete: adminsOnly,
  },
  fields: [
    {
      name: "name",
      type: "text",
      required: false,
    },
    {
      name: "role",
      type: "text",
      required: false,
    },
    {
      name: "company",
      type: "text",
      required: false,
    },
    {
      name: "testimonial",
      type: "textarea",
      required: true,
    },
    {
      name: "username",
      type: "text",
    },
    {
      name: "verified",
      type: "checkbox",
      defaultValue: false,
    },
    {
      name: "featured",
      type: "checkbox",
      defaultValue: false,
    },
    {
      name: "image",
      type: "upload",
      relationTo: "media",
      required: false,
    },
  ],
};
