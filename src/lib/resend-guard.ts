import type { Resend } from "resend";

/**
 * Keeps a non-production process from reaching real inboxes with a real key.
 *
 * A local `.env` can carry a working `RESEND_API_KEY` for a Resend-verified
 * sending domain. Nothing in the app distinguished that from production, so any
 * form submitted against `bun dev` sent real mail from the real domain to
 * whatever address was in the field, and wrote real contacts into the live
 * audience. Two people were promised "50% off forever" that way, from a laptop
 * (LAC-9216 / LAC-9223).
 *
 * `DISABLE_RESEND` already existed but is opt-out, so the dangerous setting was
 * the default. This inverts it: outside production nothing leaves the process
 * unless `ALLOW_REAL_EMAIL_IN_DEV` is set to `true`.
 *
 * The patch goes on the client's HTTP verbs rather than on `emails.send`,
 * because every namespace in the SDK (emails, batch, broadcasts, contacts,
 * segments, domains, apiKeys) issues its writes through
 * `this.resend.post|put|patch|delete`. One patch therefore covers every write
 * through this client, including the namespaces this app does not use yet.
 * Reads (`get`) stay live, so listing domains or fetching a sent email still
 * works in dev.
 *
 * **It does not cover every write to Resend.** There are three transports, and
 * each holds its own credential, so each needs its own guard:
 *
 * 1. This SDK client, patched here. Covers `src/server/**` and Better Auth.
 * 2. `@payloadcms/email-resend`, which `fetch`es api.resend.com itself.
 *    Guarded by replacing the adapter in `payload-email-guard.ts`.
 * 3. `next-auth/providers/resend`, which also `fetch`es api.resend.com inside
 *    its own `sendVerificationRequest`. Guarded by `blockedMagicLinkSender`
 *    below, wired up in `auth-providers.config.ts`.
 *
 * Transports 2 and 3 were each found after this file was written and read as
 * complete, so treat the list as the current census rather than a closed set:
 * anything that takes `RESEND_API_KEY` and calls the HTTP API directly is a
 * fourth one. `src` was grepped for other entry points and none was found.
 */

/** HTTP verbs every mutating SDK call routes through. */
const WRITE_METHODS = ["post", "put", "patch", "delete"] as const;

/** Stand-in id returned to callers in place of a real Resend resource id. */
export const BLOCKED_RESULT_ID = "resend-blocked-outside-production";

export interface RealEmailGuardEnv {
  /** `process.env.NODE_ENV`. */
  nodeEnv: string | undefined;
  /** `process.env.ALLOW_REAL_EMAIL_IN_DEV`. */
  allowRealEmail: string | undefined;
}

/**
 * True when this process must not write to Resend.
 *
 * Production always sends. Everything else - `development`, `test`, and an
 * unset `NODE_ENV` - refuses unless the override is an explicit `true`, so the
 * safe answer is the one you get by doing nothing.
 */
export const shouldBlockRealEmail = ({ nodeEnv, allowRealEmail }: RealEmailGuardEnv): boolean => {
  if (nodeEnv === "production") {
    return false;
  }

  return allowRealEmail?.trim().toLowerCase() !== "true";
};

/**
 * Replaces the client's write verbs with loggers. Mutates and returns the same
 * client, because the SDK's namespaces each hold a reference to this exact
 * object and call its methods through that reference; a wrapper or a Proxy
 * around it would be bypassed.
 */
export const applyRealEmailGuard = <T extends Resend>(client: T): T => {
  for (const method of WRITE_METHODS) {
    Object.defineProperty(client, method, {
      configurable: true,
      enumerable: false,
      writable: true,
      value: (path: string, entity?: unknown) => {
        console.warn(
          `[resend] Blocked ${method.toUpperCase()} ${path}: NODE_ENV is ` +
            `"${process.env.NODE_ENV ?? "unset"}", not "production". ` +
            "Set ALLOW_REAL_EMAIL_IN_DEV=true to send for real. Payload:",
          entity ?? null
        );

        // Success-shaped so a dev form behaves as if the mail went out. The
        // callers that read `result.data.id` get the sentinel above.
        // Not an `async` arrow: there is nothing to await, and
        // @typescript-eslint/require-await rejects one that never does.
        return Promise.resolve({ data: { id: BLOCKED_RESULT_ID }, error: null });
      },
    });
  }

  return client;
};

/**
 * The subset of Auth.js's `EmailProviderSendVerificationRequestParams` this
 * needs. Typed structurally rather than imported so the guard does not depend
 * on `@auth/core`: a narrower parameter type is still assignable where the full
 * one is expected.
 */
export interface MagicLinkRequest {
  /** The address the magic link was requested for. */
  identifier: string;
  /** The sign-in URL that would have been mailed. */
  url: string;
}

/**
 * Stand-in for the Auth.js Resend provider's `sendVerificationRequest`.
 *
 * Third transport, and the one the first two guards missed. The provider from
 * `next-auth/providers/resend` holds the API key itself and calls
 * `fetch("https://api.resend.com/emails")` inside its own
 * `sendVerificationRequest`, so it touches neither the SDK client patched above
 * nor the Payload adapter. A magic-link form against `bun dev` therefore mailed
 * whatever address was typed, from the verified domain, to anyone
 * (`AUTH_ALLOWED_EMAILS` is unset by default). Found by review on LAC-9223.
 *
 * The link is logged rather than swallowed, so a developer can still click
 * through and finish the sign-in locally.
 */
export const blockedMagicLinkSender = ({ identifier, url }: MagicLinkRequest): Promise<void> => {
  console.warn(
    `[auth] Blocked a magic-link email to ${identifier}: NODE_ENV is ` +
      `"${process.env.NODE_ENV ?? "unset"}", not "production". ` +
      "Set ALLOW_REAL_EMAIL_IN_DEV=true to send for real. Sign in with this URL:\n" +
      url
  );

  // Not an `async` arrow: there is nothing to await, and
  // @typescript-eslint/require-await rejects one that never does.
  return Promise.resolve();
};
