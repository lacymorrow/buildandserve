import { buildTimeFeatures } from "@/config/features-config";

/**
 * Whether this build ships a service worker.
 *
 * Follows the existing `PWA` feature flag, so `DISABLE_PWA=true` remains the
 * single kill-switch documented in docs/development/feature-flags.md. Dev mode
 * never registers a worker: a cached shell makes local edits look like they did
 * not apply, and Turbopack's dev server already handles its own asset serving.
 */
export function isPwaEnabled(): boolean {
  return process.env.NODE_ENV !== "development" && buildTimeFeatures.PWA_ENABLED === true;
}

/** URL the Serwist route handler serves the compiled service worker from. */
export const PWA_SW_URL = "/serwist/sw.js";
