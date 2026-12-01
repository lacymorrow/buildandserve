import type { NextAuthConfig } from "next-auth";

type Providers = NextAuthConfig["providers"];
type SessionStrategy = "jwt" | "database";

/**
 * Whether any registered provider signs people in with credentials.
 *
 * Auth.js accepts both a called provider (`Credentials({...})`) and the bare
 * factory (`Credentials`), so unwrap a function before reading its type. Our
 * own list only holds called providers today; the unwrap is here so a future
 * entry cannot slip past the check.
 */
export const hasCredentialsProvider = (providers: Providers): boolean =>
  providers.some((provider) => {
    const resolved = typeof provider === "function" ? provider() : provider;
    return resolved?.type === "credentials";
  });

/**
 * Which session strategy Auth.js can actually use for this configuration.
 *
 * A credentials sign-in has no account row to hang a database session on, so
 * Auth.js refuses the combination (https://errors.authjs.dev#unsupportedstrategy).
 * It fails two different ways depending on what else is configured, and the
 * second one is the reason this went unnoticed for so long:
 *
 * - Credentials are the only providers: `assert()` throws `UnsupportedStrategy`
 *   on every request to the Auth.js handler.
 * - Credentials alongside OAuth: nothing throws. The callback encodes a JWT
 *   into the session cookie, then every session read looks that cookie up in
 *   the sessions table, misses, and reports nobody signed in. `authorize()`
 *   succeeds and the form still bounces the user back to `/sign-in`.
 *
 * Both of our credentials-type providers are affected: the Payload-backed
 * `credentials` provider and the name-only `guest` provider.
 *
 * So the strategy follows the providers, not the adapter. The adapter is an
 * independent choice — Auth.js uses it to create users, link accounts and
 * store verification tokens under either strategy — and keeping it is what
 * preserves persistence and magic link sign-in here.
 *
 * `NEXTAUTH_SESSION_STRATEGY` is deliberately not consulted. Nothing reads it
 * as a strategy today, and honouring it would let a deployment ask for
 * `database` while credentials are on, which is the exact pairing this guards
 * against.
 */
export const resolveSessionStrategy = ({
  useDatabaseAdapter,
  providers,
}: {
  useDatabaseAdapter: boolean;
  providers: Providers;
}): SessionStrategy =>
  useDatabaseAdapter && !hasCredentialsProvider(providers) ? "database" : "jwt";
