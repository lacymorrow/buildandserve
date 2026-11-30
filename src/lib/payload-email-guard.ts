import type { PayloadEmailAdapter } from "payload";
import {
  BLOCKED_RESULT_ID,
  realEmailBlockReasonFromProcess,
  shouldBlockRealEmail,
} from "@/lib/resend-guard";

/**
 * Keeps Payload from reaching real inboxes outside production.
 *
 * `resend-guard.ts` patches the Resend SDK client, which covers every call in
 * `src/server/**`. Payload does not use that client: `@payloadcms/email-resend`
 * holds the API key itself and `fetch`es `https://api.resend.com/emails`
 * directly, so it walks straight past the SDK patch. Payload's own mail -
 * admin password resets, email verification, form-builder submissions - was
 * still leaving a laptop for real. Same defect as LAC-9223, second of three
 * transports; resend-guard.ts lists all three and where each one is closed.
 *
 * Rather than wrap the real adapter, this replaces it, so outside production
 * the live key is never handed to the adapter at all.
 */

export interface BlockedEmailAdapterArgs {
  defaultFromAddress: string;
  defaultFromName: string;
}

/**
 * A Payload email adapter that logs what it was asked to send and reports
 * success, so a dev admin flow behaves as if the mail went out.
 */
export const blockedEmailAdapter =
  ({
    defaultFromAddress,
    defaultFromName,
  }: BlockedEmailAdapterArgs): PayloadEmailAdapter<{ id: string }> =>
  () => ({
    name: "resend-blocked-outside-production",
    defaultFromAddress,
    defaultFromName,
    sendEmail: (message) => {
      console.warn(
        `[payload-email] Blocked an email to ${JSON.stringify(message.to ?? null)}: ` +
          `${realEmailBlockReasonFromProcess()}. ` +
          "Set ALLOW_REAL_EMAIL_IN_DEV=true to send for real. Payload:",
        message
      );

      // Not an `async` arrow: there is nothing to await, and
      // @typescript-eslint/require-await rejects one that never does.
      return Promise.resolve({ id: BLOCKED_RESULT_ID });
    },
  });

/**
 * The guard decision, read from `process.env` rather than `@/env` because
 * `payload.config.ts` cannot import `@/env` without breaking the build.
 */
export const payloadEmailIsBlocked = (): boolean =>
  shouldBlockRealEmail({
    nodeEnv: process.env.NODE_ENV,
    vercelEnv: process.env.VERCEL_ENV,
    allowRealEmail: process.env.ALLOW_REAL_EMAIL_IN_DEV,
  });
