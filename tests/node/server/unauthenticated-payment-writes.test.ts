import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A payment row is entitlement. `getStripePaymentStatus` and
 * `getPolarPaymentStatus` both answer `true` off a local row whose
 * `processor` matches and whose `status` is `completed`, before they ever call
 * the provider, and `hasUserPurchasedVariant` / `hasUserPurchasedProduct`
 * match on the row's metadata. So "who can write a payment row" is the same
 * question as "who can grant themselves paid access".
 *
 * LAC-5209 found two answers that should not have been on the list:
 *
 *  1. `createLemonSqueezyPayment`, a `"use server"` export in
 *     `src/server/actions/payments.ts`. Its only caller was a client
 *     component, and it took `status`, `total`, `userId` and `userEmail` from
 *     the caller. A server action is reachable by anyone who can POST its
 *     action id — it was in the server reference manifest of a real build —
 *     so an unauthenticated POST wrote a `completed` row for any email. It
 *     also created the user, with `emailVerified` stamped, which is a path to
 *     admin on an install whose admin-config email has no row yet.
 *
 *  2. `src/app/(app)/checkout/success/page.tsx`, which called
 *     `PaymentService.createPayment` on a plain GET with `orderId`, `status`
 *     and the metadata blob read straight out of the query string, and
 *     `userId` from either the session or `custom_data.user_id` in the URL.
 *     No feature flag gated the write.
 *
 * Both are gone. Order ingestion belongs to the provider webhook routes,
 * which verify a provider signature over the raw body first. These tests read
 * source text because the alternative — importing a `"use server"` module and
 * a server component to prove a negative about code that is no longer there —
 * cannot distinguish "refused" from "deleted", and deleted is the fix.
 */

const ROOT = join(__dirname, "..", "..", "..");

const readSource = (relativePath: string) =>
  readFileSync(join(ROOT, relativePath), "utf8").replace(/\r\n/g, "\n");

/** Source with block and line comments stripped, so prose cannot satisfy a test. */
const stripComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

const PAYMENTS_ACTIONS = "src/server/actions/payments.ts";
const SUCCESS_PAGE = "src/app/(app)/checkout/success/page.tsx";
const POLAR_WEBHOOK = "src/app/(app)/webhooks/polar/route.ts";
const LEMONSQUEEZY_WEBHOOK = "src/app/(app)/webhooks/lemonsqueezy/route.ts";
const STRIPE_WEBHOOK = "src/app/(app)/webhooks/stripe/route.ts";
const USER_SERVICE = "src/server/services/user-service.ts";

describe("the deleted Lemon Squeezy payment action", () => {
  it("is gone, by that name, from the whole source tree", () => {
    // Deleting the export is the fix. If it comes back, it comes back as a
    // server action with no session check unless someone re-reads LAC-5209.
    const code = stripComments(readSource(PAYMENTS_ACTIONS));
    expect(code).not.toContain("createLemonSqueezyPayment");
  });

  it("left no payment-row or user-row write behind in the actions module", () => {
    const code = stripComments(readSource(PAYMENTS_ACTIONS));

    // Nothing in a `"use server"` module may mint entitlement or an account.
    expect(code).not.toMatch(/\.insert\(\s*payments\s*\)/);
    expect(code).not.toMatch(/\.insert\(\s*users\s*\)/);
    expect(code).not.toMatch(/PaymentService\.createPayment\s*\(/);

    // The local `findOrCreateUser` that stamped `emailVerified: new Date()`
    // with the comment "Consider email verified since they made a purchase".
    expect(code).not.toContain("findOrCreateUser");
    expect(code).not.toMatch(/emailVerified/);
  });

  it("still guards the admin-only exports it always did", () => {
    // A regression here would mean the deletion took a guard with it.
    const code = stripComments(readSource(PAYMENTS_ACTIONS));
    for (const guarded of [
      "importPayments",
      "deleteAllPayments",
      "refreshAllPayments",
      "importPaymentsFromAllProviders",
    ]) {
      expect(code, `${guarded} should still exist`).toContain(guarded);
    }
    // Four admin exports, each fronted by `requireAdmin()`.
    expect(code.match(/requireAdmin\(\)/g) ?? []).toHaveLength(4);
  });
});

describe("the checkout success page", () => {
  it("reads entitlement and never writes it", () => {
    const code = stripComments(readSource(SUCCESS_PAGE));

    expect(code).not.toMatch(/createPayment\s*\(/);
    expect(code).not.toMatch(/\.insert\(/);
    // It is allowed to ask whether this user has paid.
    expect(code).toContain("PaymentService.getUserPaymentStatus(session.user.id)");
  });

  it("derives the user it asks about from the session, not the query string", () => {
    const code = stripComments(readSource(SUCCESS_PAGE));

    // `custom_data.user_id` arrives in the URL. It may still be parsed for
    // logging, but it must not be the subject of an entitlement decision.
    expect(code).not.toMatch(/customData\.user_id!/);
    expect(code).not.toMatch(/session\?\.user\?\.id \?\? customData\.user_id/);
  });
});

describe("payment webhook routes", () => {
  it("verify a signature over the raw body before writing (Lemon Squeezy)", () => {
    const code = stripComments(readSource(LEMONSQUEEZY_WEBHOOK));

    expect(code).toContain("LEMONSQUEEZY_WEBHOOK_SECRET");
    expect(code).toContain("timingSafeEqual");
    // The body must be read raw. `request.json()` would re-serialize it and
    // the HMAC is over the bytes Lemon Squeezy sent.
    expect(code).toContain("await request.text()");

    // Inside POST, the signature must be checked and the request refused
    // before anything dispatches on the event name.
    const post = code.slice(code.indexOf("export async function POST"));
    const verifyAt = post.indexOf("verifyWebhookSignature(rawBody, signature)");
    const dispatchAt = post.indexOf("switch (eventName)");
    expect(verifyAt).toBeGreaterThan(-1);
    expect(dispatchAt).toBeGreaterThan(-1);
    expect(verifyAt).toBeLessThan(dispatchAt);
    expect(post.slice(verifyAt, dispatchAt)).toContain("401");
  });

  it("verify a signature before writing (Stripe)", () => {
    const code = stripComments(readSource(STRIPE_WEBHOOK));

    expect(code).toContain("verifyStripeWebhookSignature");
    expect(code).toMatch(/stripe-signature/);
  });

  it("refuse Polar outright, because its signature is not verified", () => {
    const code = stripComments(readSource(POLAR_WEBHOOK));

    // The handler used to parse the body and call `processPolarWebhook` behind
    // a comment promising verification later. `processPolarWebhook` is a stub
    // whose writes are commented out, so refusing costs nothing — and it
    // means nobody fills that stub in behind an open door.
    expect(code).toContain("501");
    expect(code).not.toContain("processPolarWebhook");
    expect(code).not.toMatch(/JSON\.parse/);
  });
});

describe("user rows created from provider data", () => {
  it("are not pre-verified by the act of paying", () => {
    // `isAdmin` path 1 is an admin-config email match AND `user.emailVerified`.
    // A buyer types the address into the provider's checkout, so a payment is
    // no evidence they control the mailbox, and stamping the column on a new
    // row is how a config-matched email becomes admin without ever signing in.
    const code = stripComments(readSource(USER_SERVICE));
    const marker = "async findOrCreateUserByEmail";
    const start = code.indexOf(marker);
    expect(start, "findOrCreateUserByEmail not found").toBeGreaterThan(-1);

    const body = code.slice(start, start + 2000);
    expect(body).toContain("emailVerified: null");
    expect(body).not.toContain("emailVerified: new Date()");
  });
});

describe("the set of modules that may write a payment row", () => {
  /** Every .ts/.tsx file under src/, excluding tests. */
  const sourceFiles = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          walk(rel);
        } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
          out.push(rel);
        }
      }
    };
    walk("src");
    return out;
  };

  it("is exactly this allow-list, so a new writer fails this test", () => {
    // Scanned rather than asserted file by file: the risk LAC-5209 is about is
    // a *new* write path appearing somewhere reachable without a verified
    // signature, and no per-file test catches a file nobody thought to list.
    // Adding an entry here is a deliberate act and needs a reason the path
    // cannot be reached without a provider signature or an admin session.
    const allowed = new Set([
      // Signature-verified provider ingestion.
      LEMONSQUEEZY_WEBHOOK,
      STRIPE_WEBHOOK,
      // Provider import paths, reached only from admin-gated actions.
      "src/server/providers/lemonsqueezy-provider.ts",
      "src/server/providers/polar-provider.ts",
      "src/server/providers/stripe-provider.ts",
      // The service that owns the table.
      "src/server/services/payment-service.ts",
    ]);

    const writesPaymentRow = /\.insert\(\s*payments\s*\)|(?:PaymentService\.)?createPayment\s*\(/;
    const found = sourceFiles()
      .filter((file) => writesPaymentRow.test(stripComments(readSource(file))))
      .sort();

    expect(found).toEqual([...allowed].sort());

    // Named explicitly: these are the two LAC-5209 removed.
    expect(found).not.toContain(SUCCESS_PAGE);
    expect(found).not.toContain(PAYMENTS_ACTIONS);
  });

  it("is exactly this allow-list for user-row inserts too", () => {
    // `findOrCreateUser` in the payments action inserted a user with
    // `emailVerified` set, from an unauthenticated request. Same census.
    const allowed = new Set([
      // Stamps `emailVerified: null`; the one place provider data makes a user.
      USER_SERVICE,
      // Admin-gated, and inserts a synthetic placeholder with emailVerified null.
      "src/app/(app)/(admin)/admin/github/actions.ts",
      // The first-run setup wizard used to be here. LAC-5216 deleted it; the
      // census in admin-role-from-request-data.test.ts now asserts it stays gone.
    ]);

    const found = sourceFiles()
      .filter((file) => /\.insert\(\s*users\s*\)/.test(stripComments(readSource(file))))
      .sort();

    expect(found).toEqual([...allowed].sort());
  });
});
