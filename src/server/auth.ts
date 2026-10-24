import { DrizzleAdapter } from "@auth/drizzle-adapter";
import type { NextAuthResult, Session } from "next-auth";
import NextAuth from "next-auth";
import { cache } from "react";
import { buildTimeFeatures } from "@/config/features-config";
import { routes } from "@/config/routes";
import { STATUS_CODES } from "@/config/status-codes";
import { env } from "@/env";
import { isBetterAuthActive, isClerkActive } from "@/lib/auth/auth-strategy";
import { logger } from "@/lib/logger";
import { redirect, routeRedirect } from "@/lib/utils/redirect";
import { authOptions } from "@/server/auth-js/auth.config";
import { isGuestOnlyMode } from "@/server/auth-js/auth-providers-utils";
import { resolveSessionStrategy } from "@/server/auth-js/session-strategy";
import {
  betterAuthSignIn,
  betterAuthSignOut,
  getBetterAuthSession,
} from "@/server/better-auth/facade";
import { clerkSignIn, clerkSignOut, getClerkSession } from "@/server/clerk/facade";
import { db } from "@/server/db";
import { accounts, sessions, users, verificationTokens } from "@/server/db/schema";

/**
 * Module augmentation for `next-auth` types. Allows us to add custom properties to the `session`
 * object and keep type safety.
 *
 * @see https://next-auth.js.org/getting-started/typescript#module-augmentation
 */

/**
 * The adapter and the session strategy are two separate decisions.
 *
 * The adapter is on whenever there is a database to write to, and it owns user
 * records, linked accounts and magic link verification tokens.
 *
 * The strategy has to follow the providers, because Auth.js cannot create a
 * database session for a credentials sign-in. `resolveSessionStrategy` holds
 * that rule and the reasoning behind it.
 *
 * For guest users: no adapter at all, since guests never persist.
 */
// Determine if we should use database adapter
const shouldUseDatabaseAdapter = Boolean(
  env.NEXT_PUBLIC_FEATURE_DATABASE_ENABLED && db && !isGuestOnlyMode
);

const sessionStrategy = resolveSessionStrategy({
  useDatabaseAdapter: shouldUseDatabaseAdapter,
  providers: authOptions.providers,
});

const {
  auth: nextAuthAuth,
  handlers,
  signIn: nextAuthSignIn,
  signOut: nextAuthSignOut,
  unstable_update: nextAuthUpdate,
} = buildTimeFeatures.AUTH_ENABLED
  ? NextAuth({
      ...authOptions,
      trustHost: true,
      secret: env.AUTH_SECRET ?? "supersecretshipkit",
      session: {
        ...authOptions.session,
        strategy: sessionStrategy,
      },
      // Use database adapter only when not in guest-only mode and database is available
      adapter: shouldUseDatabaseAdapter
        ? DrizzleAdapter(db as any, {
            usersTable: users,
            accountsTable: accounts,
            sessionsTable: sessions,
            verificationTokensTable: verificationTokens,
          })
        : undefined,
      logger: {
        error: (code: Error, ...message: unknown[]) => {
          logger.error(code, message);
        },
        warn: (code: string, ...message: unknown[]) => {
          logger.warn(code, message);
        },
        debug: (code: string, ...message: unknown[]) => {
          logger.debug(code, message);
        },
      },
    })
  : {
      auth: () => Promise.resolve(null),
      handlers: {
        // eslint-disable-next-line @typescript-eslint/require-await -- NextAuth handler signature requires async
        GET: async (request: Request) => {
          const url = new URL(request.url);
          const path = url.pathname;
          if (path.includes("/auth/session")) {
            // Gracefully indicate no active session when auth is disabled
            return Response.json(null, { status: 200 });
          }
          return Response.json(
            {
              ok: false,
              error: "AUTH_DISABLED",
              message:
                "Authentication is not configured. Add database and/or auth provider environment variables to enable sign-in.",
              docs: "https://errors.authjs.dev#autherror",
            },
            { status: 503 }
          );
        },
        // eslint-disable-next-line @typescript-eslint/require-await -- NextAuth handler signature requires async
        POST: async () =>
          Response.json(
            {
              ok: false,
              error: "AUTH_DISABLED",
              message:
                "Authentication is not configured. Add database and/or auth provider environment variables to enable sign-in.",
              docs: "https://errors.authjs.dev#autherror",
            },
            { status: 503 }
          ),
      },
      signIn: () => Promise.resolve(),
      signOut: () => Promise.resolve(),
      unstable_update: () => Promise.resolve({} as any),
    };
/**
 * Strategy dispatch. `getAuthStrategy()` picks Clerk, Better Auth or Auth.js
 * from the environment; the exports below keep the Auth.js signatures either
 * way so the 50-odd importers of this module never see the difference. Auth.js
 * stays exactly as it was when it is the active strategy.
 */
type NextAuthSignIn = NextAuthResult["signIn"];
type NextAuthSignOut = NextAuthResult["signOut"];
type NextAuthUpdate = NextAuthResult["unstable_update"];

const signIn = (async (...args: Parameters<NextAuthSignIn>) => {
  if (isClerkActive()) return clerkSignIn(args[0], args[1]);
  if (isBetterAuthActive()) return betterAuthSignIn(args[0], args[1]);
  return (nextAuthSignIn as NextAuthSignIn)(...args);
}) as NextAuthSignIn;

const signOut = (async (...args: Parameters<NextAuthSignOut>) => {
  if (isClerkActive()) return clerkSignOut(args[0]);
  if (isBetterAuthActive()) return betterAuthSignOut(args[0]);
  return (nextAuthSignOut as NextAuthSignOut)(...args);
}) as NextAuthSignOut;

const update = (async (...args: Parameters<NextAuthUpdate>) => {
  if (isClerkActive() || isBetterAuthActive()) {
    // Clerk and Better Auth sessions are not tokens; there is nothing to refresh here.
    logger.debug("[auth] update() is a no-op under Clerk and Better Auth");
    return null;
  }
  return (nextAuthUpdate as NextAuthUpdate)(...args);
}) as NextAuthUpdate;

/**
 * `auth()` answers one question: is there a signed-in user. It deliberately has
 * no `role` option, because a role option here used to be accepted and never
 * enforced, so `auth({ protect: true, role: "admin" })` read like a gate and
 * passed every signed-in user.
 *
 * Authorization lives in one place instead: `isAdmin()` in
 * `@/server/services/admin-service` for admin gates, and `RBACService` in
 * `@/server/services/rbac` for permission keys. Gate inside the route, after
 * `auth()` has told you who the caller is.
 */
interface AuthProps {
  errorCode?: string;
  nextUrl?: string;
  protect?: boolean;
  redirect?: boolean;
  redirectTo?: string;
}
type ProtectedSession = Session & { user: NonNullable<Session["user"]> };

/**
 * Resolve the active provider's session, memoized for the life of one server
 * render.
 *
 * The memo takes no arguments on purpose. React's cache() keys a call on its
 * arguments, and an object argument is keyed by reference through a WeakMap, so
 * `cache(authWithOptions)` could never hit: every callsite writes its options
 * as a fresh inline literal. Arity splits too, which means a page that calls
 * both `auth()` and `auth({ protect: true })` would land on two different cache
 * nodes even with a stable reference.
 *
 * Keying on flat primitives would fix the WeakMap half of that and still leave
 * the arity split, and it would key on options this function does not read. The
 * session lookup depends on nothing but the request, so the honest key is no
 * key: one cache node per render, shared by every callsite whatever it passes.
 * That makes the protect/redirect logic in authWithOptions pure and cheap, and
 * it is deliberately left out of the memo, since a memoized redirect would be
 * replayed for callers that asked for different options.
 *
 * Outside a server render (route handlers, scripts, tests) React's cache()
 * degrades to a plain call, so correctness never depends on the memo.
 */
const getActiveSession = cache(async (): Promise<Session | null> => {
  if (isClerkActive()) {
    return getClerkSession();
  }
  if (isBetterAuthActive()) {
    return getBetterAuthSession();
  }
  return nextAuthAuth();
});

// Overloads and implementation for authWithOptions
function authWithOptions(props: { protect: true } & AuthProps): Promise<ProtectedSession>;
function authWithOptions(props?: AuthProps): Promise<Session | null>;
async function authWithOptions(props?: AuthProps) {
  const session = await getActiveSession();
  const { errorCode, redirect: shouldRedirect, nextUrl } = props ?? {};

  // Route protected
  // Use clear boolean logic without nullish coalescing on non-nullish expressions
  const protect =
    (props?.protect ?? false) || props?.redirectTo !== undefined || (shouldRedirect ?? false);
  // Under Clerk, src/proxy.ts forwards the sign-in route to Clerk's hosted page.
  const redirectTo = props?.redirectTo ?? routes.auth.signIn;

  const handleRedirect = (code: string) => {
    logger.warn(`[authWithOptions] Redirecting to ${redirectTo} with code ${code}`);

    // Determine if we're in a route handler context
    const isFromRouteHandler = typeof Response !== "undefined" && typeof window === "undefined";

    if (isFromRouteHandler) {
      return routeRedirect(redirectTo, {
        code,
        nextUrl,
      });
    }

    return redirect(redirectTo, {
      code,
      nextUrl,
    });
  };

  // TODO: Handle refresh token error
  // if (session?.error === "RefreshTokenError") {
  //   return handleRedirect(STATUS_CODES.AUTH_REFRESH.code);
  // }

  if (protect && !session?.user?.id) {
    return handleRedirect(errorCode ?? STATUS_CODES.AUTH.code);
  }

  return session;
}

export {
  // The memo lives on getActiveSession above, not here. Do not wrap this
  // function in cache(). It would memoize the protect/redirect decision along
  // with the session, so a caller passing different options would be served
  // another caller's redirect. It also cannot hit for any callsite that passes
  // options, because cache() keys an object argument by reference and those
  // callsites write a fresh literal. (It did hit for the bare auth() callsites,
  // which pass no argument and so share the root cache node. getActiveSession
  // now covers those and the option-passing ones from the same entry.)
  authWithOptions as auth,
  handlers,
  signIn,
  signOut,
  update,
};

// export {
//     invalidateSessionToken,
//     validateToken,
//     isSecureContext,
// } from "./auth.config";
