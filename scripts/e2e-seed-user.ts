/**
 * Seed the E2E credentials-auth test user into Payload CMS.
 *
 * Run as a subprocess by tests/e2e/global-setup.ts after the Drizzle
 * schema is pushed and before the Playwright webServer boots. Booting
 * Payload here also pushes Payload's own schema (dev-mode push), so the
 * `users` table exists — and onInit seeding runs — before the dev server
 * starts, keeping first-request compile times down.
 *
 * Requires DATABASE_URL and PAYLOAD_SECRET (or APP_SECRET).
 */

const email = process.env.E2E_TEST_EMAIL ?? "test@shipkit.io";
const password = process.env.E2E_TEST_PASSWORD ?? "shipkit";

async function main() {
  // getPayloadClient() gates on env.NEXT_PUBLIC_FEATURE_PAYLOAD_ENABLED,
  // which next.config injects from features-config at dev/build time. This
  // script runs under bare tsx where that injection never happens, so set
  // it here — before the dynamic import below evaluates @/env.
  process.env.NEXT_PUBLIC_FEATURE_PAYLOAD_ENABLED ??= "true";
  const { getPayloadClient } = await import("@/lib/payload/payload");

  const payload = await getPayloadClient();
  if (!payload) {
    throw new Error(
      "Payload failed to initialize — check DATABASE_URL and PAYLOAD_SECRET/APP_SECRET."
    );
  }

  const existing = await payload.find({
    collection: "users",
    where: { email: { equals: email } },
  });

  const existingUser = existing.docs[0];
  if (existingUser) {
    // Reset the password so a stale user from a previous run can't break login.
    await payload.update({
      collection: "users",
      id: existingUser.id,
      data: { password },
    });
    console.log(`[e2e-seed] Reset password for existing test user ${email}`);
  } else {
    await payload.create({
      collection: "users",
      // Name the role: this runs against a clean database, so leaving it out
      // would hit the `role` defaultValue's empty-collection branch and make
      // the credentials-auth fixture a CMS admin. It only needs to sign in.
      data: { email, password, role: "user" },
    });
    console.log(`[e2e-seed] Created test user ${email}`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("[e2e-seed] Failed to seed test user:", error);
    process.exit(1);
  });
