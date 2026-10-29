"use server";

import { z } from "zod";
import { createServerAction } from "zsa";
import { BASE_URL } from "@/config/base-url";
import type { FeatureKey } from "@/config/features-config";
import { STATUS_CODES } from "@/config/status-codes";
import { env } from "@/env";
import { isBetterAuthActive } from "@/lib/auth/auth-strategy";
import { logger } from "@/lib/logger";
import { resend } from "@/lib/resend";
import { forgotPasswordSchema, resetPasswordSchema, signInActionSchema } from "@/lib/schemas/auth";
import type { ActionState } from "@/lib/utils/validated-action";
import { betterAuthCredentials } from "@/server/better-auth/facade";
import {
  assertFeatureEnabled,
  FEATURE_DISABLED_MESSAGE,
  withFeature,
} from "@/server/feature-guard";
import { AuthService } from "@/server/services/auth-service";
import type { UserRole } from "@/types/user";

export interface AuthOptions {
  redirectTo?: string;
  redirect?: boolean;
  protect?: boolean;
  role?: UserRole;
  nextUrl?: string;
  errorCode?: string;
  email?: string;
}

/**
 * Which table row owns password login depends on the active strategy. Better
 * Auth hashes and stores the password itself; Auth.js delegates to the
 * Payload-backed credentials provider. Guarding on the wrong one would refuse a
 * working deployment, so the key is resolved per call rather than per module.
 */
const passwordLoginFeature = (): FeatureKey =>
  isBetterAuthActive() ? "BETTER_AUTH" : "AUTH_CREDENTIALS";

/**
 * Provider id to the table row that configures it. `DISABLE_AUTH_GITHUB` hid
 * the GitHub button and left this action callable with `providerId: "github"`;
 * the map is what closes that.
 *
 * Every id in `allProviderDetails` (`auth-js/auth-providers-utils.ts`) needs an
 * entry here. The ids are not all OAuth: `resend` sends a magic link and
 * `guest` mints a session, and both reach this action from the UI.
 */
const PROVIDER_FEATURES: Record<string, FeatureKey> = {
  bitbucket: "AUTH_BITBUCKET",
  discord: "AUTH_DISCORD",
  github: "AUTH_GITHUB",
  gitlab: "AUTH_GITLAB",
  google: "AUTH_GOOGLE",
  guest: "AUTH_GUEST",
  resend: "AUTH_RESEND",
  twitter: "AUTH_TWITTER",
  vercel: "AUTH_VERCEL",
};

/**
 * The feature row that owns a sign-in, or a refusal if the id maps to none.
 *
 * There is deliberately no fallback. An earlier version resolved an unmapped id
 * to the `AUTH` umbrella, which is on whenever any method is on, so the guard
 * was a no-op for every id missing from the map: `DISABLE_AUTH_RESEND` did not
 * stop an unauthenticated magic-link send and removing `ENABLE_AUTH_GUEST` did
 * not stop a guest session being minted. Provider registration happens at build
 * time while this runs per request, so a stale-but-registered provider is
 * exactly the case the kill switch has to catch. Refusing an unmapped id is
 * also what stops the map being silently outgrown by the next provider added.
 */
const providerFeature = (providerId: string): FeatureKey => {
  // Password login is the one id whose row depends on the active strategy.
  if (providerId === "credentials") return passwordLoginFeature();

  /*
   * `Object.hasOwn`, not a truthiness test on the lookup. The map is a plain
   * object literal, so a bare read resolves every name on `Object.prototype`
   * ("toString", "constructor", "valueOf", ...) to an inherited value, and a
   * truthy one skipped the refusal below. None of them was a bypass, but the
   * ones holding a function reached `assertFeatureEnabled`, which calls a
   * function selector: the caller picked which function ran on a path
   * reachable without a session, and 8 of the 12 threw a raw `TypeError`
   * instead of refusing. An own-property check is the whole fix.
   */
  const feature = Object.hasOwn(PROVIDER_FEATURES, providerId)
    ? PROVIDER_FEATURES[providerId]
    : undefined;
  if (!feature) {
    // Not "disabled", unmapped. Logged with the id sanitised, since it is
    // caller-controlled and the refusal log is otherwise free of request data.
    logger.warn("Refused a sign-in for an unmapped provider id", {
      providerId: providerId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32),
    });
    throw new Error(FEATURE_DISABLED_MESSAGE);
  }
  return feature;
};

export const signInWithOAuthAction = async ({
  providerId,
  options,
}: {
  providerId: string;
  options?: AuthOptions;
}) => {
  assertFeatureEnabled(providerFeature(providerId));
  return await AuthService.signInWithOAuth(providerId, options);
};

export const signInAction = createServerAction()
  .input(signInActionSchema)
  .handler(async ({ input }) => {
    assertFeatureEnabled(passwordLoginFeature());
    if (isBetterAuthActive()) {
      await betterAuthCredentials.signIn({
        email: input.email,
        password: input.password,
        redirect: input.redirect ?? true,
        redirectTo: input.redirectTo,
      });
      return null;
    }
    await AuthService.signInWithCredentials({
      email: input.email,
      password: input.password,
      redirect: input.redirect,
      redirectTo: input.redirectTo,
    });
    return null;
  });

const CredentialsSchema = z.object({
  email: z.string().email(),
  password: z.string().min(4),
  redirect: z.boolean().optional(),
  redirectTo: z.string().optional(),
});

type SignInCredentialsInput = z.infer<typeof CredentialsSchema>;

export const signInWithCredentialsAction = withFeature(
  passwordLoginFeature,
  () => ({ ok: false as const, error: FEATURE_DISABLED_MESSAGE }),
  async (input: SignInCredentialsInput) => {
    // Validate input using the schema (optional but good practice)
    const parsed = CredentialsSchema.safeParse(input);
    if (!parsed.success) {
      console.error("Invalid input to signInWithCredentialsAction:", parsed.error);
      return { ok: false, error: "Invalid input data" };
    }

    const { email, password, redirect, redirectTo } = parsed.data;

    if (isBetterAuthActive()) {
      // Redirects throw past this action on purpose; only the non-redirect
      // result needs the same `{ ok, url | error }` shape as the Auth.js path.
      return betterAuthCredentials.signIn({
        email,
        password,
        redirect: redirect ?? false,
        redirectTo,
      });
    }

    try {
      const result = await AuthService.signInWithCredentials({
        email,
        password,
        redirect: redirect ?? false, // Use provided redirect, default to false
        redirectTo,
      });

      /*
       * `signInWithCredentials` either returns `{ ok: true, url }` or throws, so
       * there is no failure shape to forward from here. The `!result.ok` branch
       * that used to sit here read `result.error`, which never existed on that
       * return; typecheck says so now that the service's type is honest.
       * Failures arrive in the catch below. LAC-5021.
       */
      return { ok: true, url: result.url };
    } catch (error: any) {
      // Check if it's an AuthError from next-auth
      if (error.type === "CredentialsSignin" || error.code === "CredentialsSignin") {
        return { ok: false, error: STATUS_CODES.CREDENTIALS.message };
      }

      // Known credential errors don't need extra logging
      if (error.message === STATUS_CODES.CREDENTIALS.message) {
        return { ok: false, error: error.message };
      }

      console.error("Error in signInWithCredentialsAction:", error);
      return { ok: false, error: error.message ?? "Sign in failed" };
    }
  }
);

export const signUpWithCredentialsAction = withFeature(
  passwordLoginFeature,
  () => ({ ok: false as const, error: FEATURE_DISABLED_MESSAGE }),
  async (_prevState: ActionState, formData: FormData) => {
    const parsed = CredentialsSchema.safeParse(Object.fromEntries(formData));

    if (!parsed.success) {
      return { ok: false, error: "Invalid form data" };
    }
    if (isBetterAuthActive()) {
      // Better Auth hashes the password, creates the rows and sets the session
      // cookie; verification email (when Resend is configured) is sent by its config.
      return betterAuthCredentials.signUp(parsed.data);
    }
    try {
      const result = await AuthService.signUpWithCredentials(parsed.data);

      /*
       * Same as the sign-in action above: `signUpWithCredentials` returns
       * `{ ok: true, user }` or throws, so the `!result.ok` branch that used to
       * sit here read a `result.error` that never existed. The catch below owns
       * failures. LAC-5021.
       */

      // Send verification email (moved from auth service for clarity)
      try {
        if (!resend) {
          console.warn("Resend client not initialized - skipping verification email");
        } else {
          const RESEND_FROM_EMAIL = env.RESEND_FROM_EMAIL ?? "noreply@example.com";
          await resend.emails.send({
            from: RESEND_FROM_EMAIL,
            to: parsed.data.email,
            subject: "Welcome to Our App - Verify Your Email",
            html: `
							<p>Welcome! Your account has been created.</p>
							<p>You can now sign in and start using the app:</p>
							<a href="${BASE_URL}/sign-in">Sign In</a>
						`,
          });
        }
      } catch (emailError) {
        console.error("Failed to send verification email", emailError);
        // Proceed with sign-up even if email fails, but log the error
      }

      return { ok: true, user: result.user }; // Only return necessary info
    } catch (error: any) {
      console.error("Error in signUpWithCredentialsAction:", error);
      return { ok: false, error: error.message ?? "Sign up failed" };
    }
  }
);

export const signOutAction = async (options?: AuthOptions) => {
  return await AuthService.signOut(options);
};

export const forgotPasswordAction = createServerAction()
  .input(forgotPasswordSchema)
  .handler(async ({ input }) => {
    try {
      // Inside the `try` on purpose: the catch below answers every cause with
      // one fixed string, and a disabled feature should not be the one failure
      // this unauthenticated endpoint describes in detail.
      assertFeatureEnabled(passwordLoginFeature());
      if (isBetterAuthActive()) {
        await betterAuthCredentials.forgotPassword(input.email);
        return { ok: true };
      }
      await AuthService.forgotPassword(input.email);
      return { ok: true };
    } catch (error) {
      console.error("Error in forgotPasswordAction:", error);
      // A fixed string, never `error.message`. This endpoint is
      // unauthenticated and the value is rendered straight into a toast, so
      // echoing the internal error handed implementation detail to anyone who
      // could induce a failure (LAC-4776).
      return {
        ok: false,
        error: STATUS_CODES.AUTH_ERROR.message,
      };
    }
  });

export const resetPasswordAction = createServerAction()
  .input(resetPasswordSchema)
  .handler(async ({ input }) => {
    try {
      // Same reason as forgotPasswordAction: flattened by the catch below.
      assertFeatureEnabled(passwordLoginFeature());
      if (isBetterAuthActive()) {
        await betterAuthCredentials.resetPassword(input.token, input.password);
        return { ok: true };
      }
      await AuthService.resetPassword(input.token, input.password);
      return { ok: true };
    } catch (error) {
      console.error("Error in resetPasswordAction:", error);
      // Same rule as forgotPasswordAction: one fixed string for every cause.
      // An expired token and a database fault are both reported as a bad link,
      // which is the only distinction a caller is entitled to make.
      return {
        ok: false,
        error: STATUS_CODES.PASSWORD_RESET_ERROR.message,
      };
    }
  });
