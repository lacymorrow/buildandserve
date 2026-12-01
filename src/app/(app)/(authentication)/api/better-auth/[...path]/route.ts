import { env } from "@/env";

/**
 * Better Auth API route handler
 * @see https://www.better-auth.com/docs/installation/nextjs
 *
 * This handles all Better Auth endpoints:
 * - /api/better-auth/sign-in
 * - /api/better-auth/sign-up
 * - /api/better-auth/sign-out
 * - /api/better-auth/session
 * - /api/better-auth/callback/*
 * etc.
 *
 * Only active when Better Auth is properly configured with a database connection.
 */

const isBetterAuthConfigured = env.NEXT_PUBLIC_FEATURE_BETTER_AUTH_ENABLED;

const notConfiguredResponse = () => new Response("Better Auth is not configured", { status: 404 });

/**
 * Loads the Better Auth handler. The config module reads from `@/env`, opens
 * the Drizzle pool, and builds the Better Auth instance at import time, so a
 * schema drift or driver mismatch surfaces here. If that import throws we log
 * the stack and fall back to the gate 404 so prod does not answer with a bare
 * 500 while Better Auth is dark-launched behind the flag.
 */
async function loadAuthHandler(): Promise<
  ((request: Request) => Promise<Response> | Response) | null
> {
  try {
    const { auth } = await import("@/server/better-auth/config");
    return auth.handler;
  } catch (error) {
    console.error("[better-auth] Failed to load config, falling back to 404 gate.", error);
    return null;
  }
}

export async function GET(request: Request) {
  if (!isBetterAuthConfigured) return notConfiguredResponse();
  const handler = await loadAuthHandler();
  if (!handler) return notConfiguredResponse();
  return handler(request);
}

export async function POST(request: Request) {
  if (!isBetterAuthConfigured) return notConfiguredResponse();
  const handler = await loadAuthHandler();
  if (!handler) return notConfiguredResponse();
  return handler(request);
}
