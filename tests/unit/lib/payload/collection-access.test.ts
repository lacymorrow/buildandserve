import type { CollectionConfig, GlobalConfig } from "payload";
import { describe, expect, it, vi } from "vitest";

import { FAQs } from "@/lib/payload/collections/FAQs";
import { Features } from "@/lib/payload/collections/Features";
import { Media } from "@/lib/payload/collections/Media";
import { Pages } from "@/lib/payload/collections/Pages";
import { RBAC } from "@/lib/payload/collections/RBAC";
import { Testimonials } from "@/lib/payload/collections/Testimonials";
import { Users } from "@/lib/payload/collections/Users";
import { VercelDeployments } from "@/lib/payload/collections/VercelDeployments";
import { Settings } from "@/lib/payload/globals/Settings";

/*
 * LAC-5082. Payload's default for create/update/delete is "any authenticated
 * user", and credentials registration puts every signup in the Payload users
 * collection. These tests pin the access functions so the default can never
 * come back by omission.
 */

const admin = { id: 1, email: "owner@example.com", collection: "users", role: "admin" };
const member = { id: 2, email: "member@example.com", collection: "users", role: "user" };
/** A row created before the `role` field existed. */
const legacy = { id: 3, email: "legacy@example.com", collection: "users" };

const reqFor = (user: unknown) => ({ req: { user } }) as any;

/*
 * Access functions may be sync or async, and `.resolves` needs a thenable
 * either way, so every call goes through here.
 */
const call = async (fn: unknown, user: unknown) => {
  expect(fn, "access function must be declared").toBeTypeOf("function");
  return (fn as (args: unknown) => unknown)(reqFor(user));
};

const WRITES = ["create", "update", "delete"] as const;

type RoleField = { defaultValue?: (args: unknown) => Promise<unknown> } | undefined;

const CONTENT_COLLECTIONS: [string, CollectionConfig][] = [
  ["faqs", FAQs],
  ["features", Features],
  ["media", Media],
  ["pages", Pages],
  ["testimonials", Testimonials],
];

describe("payload collection access", () => {
  describe.each(CONTENT_COLLECTIONS)("%s", (_slug, collection) => {
    it("stays publicly readable", async () => {
      await expect(call(collection.access?.read, undefined)).resolves.toBe(true);
    });

    it.each(WRITES)("refuses %s to a non-admin", async (operation) => {
      const access = collection.access?.[operation];
      await expect(call(access, member)).resolves.toBe(false);
      await expect(call(access, legacy)).resolves.toBe(false);
      await expect(call(access, undefined)).resolves.toBe(false);
    });

    it.each(WRITES)("allows %s to an admin", async (operation) => {
      await expect(call(collection.access?.[operation], admin)).resolves.toBe(true);
    });
  });

  /*
   * Not in CONTENT_COLLECTIONS: this one is the authorization model, not
   * marketing copy, so public read is wrong for it (LAC-5082).
   */
  describe("rbac", () => {
    it("is not publicly readable: rows describe the permission system", async () => {
      await expect(call(RBAC.access?.read, undefined)).resolves.toBe(false);
      await expect(call(RBAC.access?.read, member)).resolves.toBe(false);
      await expect(call(RBAC.access?.read, legacy)).resolves.toBe(false);
      await expect(call(RBAC.access?.read, admin)).resolves.toBe(true);
    });

    it.each(WRITES)("refuses %s to a non-admin", async (operation) => {
      const access = RBAC.access?.[operation];
      await expect(call(access, member)).resolves.toBe(false);
      await expect(call(access, legacy)).resolves.toBe(false);
      await expect(call(access, undefined)).resolves.toBe(false);
    });

    it.each(WRITES)("allows %s to an admin", async (operation) => {
      await expect(call(RBAC.access?.[operation], admin)).resolves.toBe(true);
    });
  });

  describe("vercel-deployments", () => {
    it("is not publicly readable: rows hold production deploy hook URLs", async () => {
      await expect(call(VercelDeployments.access?.read, undefined)).resolves.toBe(false);
      await expect(call(VercelDeployments.access?.read, member)).resolves.toBe(false);
      await expect(call(VercelDeployments.access?.read, admin)).resolves.toBe(true);
    });

    it("refuses create to a non-admin", async () => {
      await expect(call(VercelDeployments.access?.create, member)).resolves.toBe(false);
      await expect(call(VercelDeployments.access?.create, undefined)).resolves.toBe(false);
    });

    it("never allows update or delete", async () => {
      await expect(call(VercelDeployments.access?.update, admin)).resolves.toBe(false);
      await expect(call(VercelDeployments.access?.delete, admin)).resolves.toBe(false);
    });
  });

  describe("settings global", () => {
    const settings = Settings as GlobalConfig;

    it("stays publicly readable", async () => {
      await expect(call(settings.access?.read, undefined)).resolves.toBe(true);
    });

    it("refuses update to a non-admin", async () => {
      await expect(call(settings.access?.update, member)).resolves.toBe(false);
      await expect(call(settings.access?.update, undefined)).resolves.toBe(false);
      await expect(call(settings.access?.update, admin)).resolves.toBe(true);
    });
  });

  describe("users", () => {
    it("refuses the admin panel to a non-admin", async () => {
      await expect(call(Users.access?.admin, member)).resolves.toBe(false);
      await expect(call(Users.access?.admin, legacy)).resolves.toBe(false);
      await expect(call(Users.access?.admin, undefined)).resolves.toBe(false);
      await expect(call(Users.access?.admin, admin)).resolves.toBe(true);
    });

    it("narrows read to the caller's own row for a non-admin", async () => {
      await expect(call(Users.access?.read, member)).resolves.toEqual({
        id: { equals: member.id },
      });
      await expect(call(Users.access?.read, admin)).resolves.toBe(true);
      await expect(call(Users.access?.read, undefined)).resolves.toBe(false);
    });

    it("narrows update to the caller's own row for a non-admin", async () => {
      await expect(call(Users.access?.update, member)).resolves.toEqual({
        id: { equals: member.id },
      });
    });

    it("refuses create, delete and unlock to a non-admin", async () => {
      await expect(call(Users.access?.create, member)).resolves.toBe(false);
      await expect(call(Users.access?.delete, member)).resolves.toBe(false);
      await expect(call(Users.access?.unlock, member)).resolves.toBe(false);
    });

    it("refuses a role write to a non-admin, so nobody can promote themselves", async () => {
      const role = Users.fields.find((field) => "name" in field && field.name === "role");
      expect(role, "the users collection needs a role field").toBeDefined();
      const access = (role as { access?: Record<string, (args: unknown) => unknown> }).access;

      await expect(call(access?.update, member)).resolves.toBe(false);
      await expect(call(access?.create, member)).resolves.toBe(false);
      await expect(call(access?.update, admin)).resolves.toBe(true);
    });

    it("does not treat a user from another auth collection as an admin", async () => {
      const impostor = { id: 9, collection: "customers", role: "admin" };
      await expect(call(Users.access?.admin, impostor)).resolves.toBe(false);
      await expect(call(Pages.access?.create, impostor)).resolves.toBe(false);
    });
  });

  describe("users role default: the first account becomes the admin", () => {
    const roleField = Users.fields.find(
      (field) => "name" in field && field.name === "role"
    ) as RoleField;

    const defaultFor = async (totalDocs: number) => {
      const count = vi.fn().mockResolvedValue({ totalDocs });
      const value = await roleField?.defaultValue?.({ req: { payload: { count } } } as any);
      return { value, count };
    };

    it("hands admin to the very first account, which is Payload's create-first-user screen", async () => {
      const { value } = await defaultFor(0);
      expect(value).toBe("admin");
    });

    it("hands plain user to every account after that", async () => {
      const { value } = await defaultFor(1);
      expect(value).toBe("user");
    });

    it("counts without going through access control, so an anonymous create still counts", async () => {
      const { count } = await defaultFor(0);
      expect(count).toHaveBeenCalledWith(
        expect.objectContaining({ collection: "users", overrideAccess: true })
      );
    });
  });
});
