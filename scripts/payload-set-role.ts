/**
 * Set a Payload CMS user's role.
 *
 * The Payload `users` collection is the password store for credentials
 * sign-in, so most rows in it are ordinary site accounts. Only `role: "admin"`
 * opens /cms (see `src/lib/payload/access.ts`), and that role can only be
 * written by an existing admin or by this script, which needs the deployment's
 * own DATABASE_URL and PAYLOAD_SECRET.
 *
 * Runs through `payload run`, which loads the Payload config the same way the
 * app does. A plain `tsx` run cannot: the config is reached through the
 * `@payload-config` alias and Payload's own module loader.
 *
 * Usage:
 *   bun run payload:role you@example.com admin
 *   bun run payload:role someone@example.com user
 */

import config from "@payload-config";
import { getPayload } from "payload";

const ROLES = ["admin", "user"] as const;
type Role = (typeof ROLES)[number];

const isRole = (value: string): value is Role => (ROLES as readonly string[]).includes(value);

async function main() {
  const [email, role] = process.argv.slice(2);

  if (!email || !role) {
    console.error("Usage: bun run payload:role <email> <admin|user>");
    process.exit(1);
  }

  if (!isRole(role)) {
    console.error(`Unknown role "${role}". Expected one of: ${ROLES.join(", ")}`);
    process.exit(1);
  }

  const payload = await getPayload({ config });

  const found = await payload.find({
    collection: "users",
    where: { email: { equals: email } },
    limit: 2,
  });

  if (found.docs.length === 0) {
    console.error(`No Payload user with email ${email}.`);
    process.exit(1);
  }

  if (found.docs.length > 1) {
    console.error(`${found.docs.length} Payload users share the email ${email}. Fix that first.`);
    process.exit(1);
  }

  const user = found.docs[0]!;

  await payload.update({
    collection: "users",
    id: user.id,
    data: { role },
  });

  console.log(`${email} is now role "${role}".`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("Failed to set the role:", error);
    process.exit(1);
  });
