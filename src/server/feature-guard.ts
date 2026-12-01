/**
 * Server-side feature guard.
 *
 * `DISABLE_<FEATURE>` used to be a UI hint. The flag hid the form and left the
 * server action behind it callable by anyone who could POST a server action id,
 * so an operator reaching for a kill switch got less than they thought. This
 * module is the one place that decides what "off" means for server code; the
 * actions only say which feature they belong to.
 *
 * Two things matter about how the answer is computed.
 *
 * It evaluates the feature table against `process.env` at call time rather than
 * reading the `NEXT_PUBLIC_FEATURE_*` flags. Next inlines those at build time
 * from `next.config.ts`, so a static read works and a read keyed by a variable
 * is `undefined` at runtime, which would fail every feature closed. Evaluating
 * the table dodges that, and it makes the kill switch take effect on the next
 * request instead of the next build.
 *
 * It imports `features-config`, not `features-table`, and that is load-bearing.
 * Loading `features-config` runs its public-env mirroring, which copies e.g.
 * `STRIPE_PUBLISHABLE_KEY` to `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`. Without it,
 * a feature whose `env` condition names the public form would read as off for
 * an operator who only ever set the base form.
 *
 * The answer is not cached. Evaluating the table walks ~60 static entries, far
 * cheaper than anything the guarded actions go on to do, and a fresh read is
 * what keeps the kill switch live and the tests honest.
 */

// A client import would read an empty `process.env`, so every feature would
// come back off and the guard would refuse everything. Make that a build error
// rather than a runtime surprise.
import "server-only";

import {
  computeBuildTimeFeatures,
  type FeatureKey,
  featureFlagName,
} from "@/config/features-config";
import { logger } from "@/lib/logger";

/**
 * Which feature an action belongs to. A function when the answer depends on
 * request-time state, such as password login belonging to `BETTER_AUTH` under
 * one auth strategy and `AUTH_CREDENTIALS` under the other.
 */
export type FeatureSelector = FeatureKey | (() => FeatureKey);

/**
 * As `FeatureSelector`, but the function is handed the action's own arguments,
 * for an action that dispatches on one: `createPayment({ provider: "stripe" })`
 * belongs to `STRIPE`, the same call with `"polar"` belongs to `POLAR`.
 */
export type ArgsFeatureSelector<TArgs extends unknown[]> =
  FeatureKey | ((...args: NoInfer<TArgs>) => FeatureKey);

/**
 * What a caller sees when a feature is off. It deliberately names neither the
 * feature nor the missing key: some of these refusals are reachable without a
 * session, and the env shape is not something they should hand out. The feature
 * key goes to the server log instead.
 */
export const FEATURE_DISABLED_MESSAGE = "This feature is not available.";

/** Thrown by `assertFeatureEnabled`, for actions that signal failure by throwing. */
export class FeatureDisabledError extends Error {
  readonly feature: FeatureKey;

  constructor(feature: FeatureKey) {
    super(FEATURE_DISABLED_MESSAGE);
    this.name = "FeatureDisabledError";
    this.feature = feature;
  }
}

/**
 * True when `feature` and everything it requires is configured and not killed.
 *
 * Fails closed: a table row whose conditions cannot be satisfied from the
 * current environment reads as off.
 */
export const isFeatureEnabled = (feature: FeatureKey): boolean => {
  const flags = computeBuildTimeFeatures(process.env);
  return flags[featureFlagName(feature)] === true;
};

const resolve = <TArgs extends unknown[]>(
  feature: ArgsFeatureSelector<TArgs>,
  args: TArgs
): FeatureKey => (typeof feature === "function" ? feature(...args) : feature);

/** One format for every refusal, wherever it is refused from. */
const logRefusal = (feature: FeatureKey) => {
  logger.warn("Refused a server action for a disabled feature", { feature });
};

/**
 * Refuse by throwing. For actions that already surface failure as a thrown
 * error, and for the ones wrapped in a `try` whose `catch` flattens every cause
 * into a single fixed message.
 */
export const assertFeatureEnabled = (feature: FeatureSelector): void => {
  const key = resolve(feature, []);
  if (isFeatureEnabled(key)) return;
  logRefusal(key);
  throw new FeatureDisabledError(key);
};

/**
 * Refuse by returning, so the caller sees the failure shape it already renders.
 *
 * ```ts
 * export const connectGitHub = withFeature(
 *   "GITHUB_API",
 *   () => ({ success: false, error: FEATURE_DISABLED_MESSAGE }),
 *   async () => { ... }
 * );
 * ```
 *
 * `feature` may be a function of the action's arguments, which is how an action
 * that dispatches on a provider picks the right row.
 *
 * `refusal` is a factory rather than a value so each call gets its own object
 * and no caller can mutate a shared one.
 */
export const withFeature = <TArgs extends unknown[], TResult, TRefusal>(
  feature: ArgsFeatureSelector<TArgs>,
  refusal: () => TRefusal,
  handler: (...args: TArgs) => Promise<TResult>
) => {
  return async (...args: TArgs): Promise<TResult | TRefusal> => {
    const key = resolve(feature, args);
    if (!isFeatureEnabled(key)) {
      logRefusal(key);
      return refusal();
    }
    return handler(...args);
  };
};
