import type { NextAuthConfig } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hasCredentialsProvider, resolveSessionStrategy } from "@/server/auth-js/session-strategy";

type Providers = NextAuthConfig["providers"];

const oauthProvider = {
  id: "github",
  name: "GitHub",
  type: "oauth",
} as unknown as Providers[number];
const emailProvider = {
  id: "resend",
  name: "Resend",
  type: "email",
} as unknown as Providers[number];
const credentialsProvider = {
  id: "credentials",
  name: "Credentials",
  type: "credentials",
} as unknown as Providers[number];
const guestProvider = {
  id: "guest",
  name: "guest",
  type: "credentials",
} as unknown as Providers[number];

/**
 * Regression coverage for LAC-5021. Auth.js refuses a credentials sign-in under
 * the `database` session strategy, so pairing the two registers a sign-in form
 * that can never create a session.
 */
describe("resolveSessionStrategy", () => {
  it("never returns the database strategy while a credentials provider is registered", () => {
    expect(
      resolveSessionStrategy({
        useDatabaseAdapter: true,
        providers: [oauthProvider, credentialsProvider],
      })
    ).toBe("jwt");
  });

  it("never returns the database strategy while the guest provider is registered", () => {
    // The guest provider is a Credentials provider with a different id, so it
    // hits the same Auth.js restriction.
    expect(
      resolveSessionStrategy({
        useDatabaseAdapter: true,
        providers: [oauthProvider, guestProvider],
      })
    ).toBe("jwt");
  });

  it("keeps the database strategy for an OAuth-only deployment", () => {
    expect(
      resolveSessionStrategy({
        useDatabaseAdapter: true,
        providers: [oauthProvider],
      })
    ).toBe("database");
  });

  it("keeps the database strategy when magic link is the only non-OAuth method", () => {
    expect(
      resolveSessionStrategy({
        useDatabaseAdapter: true,
        providers: [oauthProvider, emailProvider],
      })
    ).toBe("database");
  });

  it("returns jwt when there is no adapter to store sessions in", () => {
    expect(
      resolveSessionStrategy({
        useDatabaseAdapter: false,
        providers: [oauthProvider],
      })
    ).toBe("jwt");
  });

  it("holds the invariant across every adapter and provider combination", () => {
    const providerSets: Providers[] = [
      [],
      [oauthProvider],
      [emailProvider],
      [credentialsProvider],
      [guestProvider],
      [oauthProvider, credentialsProvider],
      [oauthProvider, emailProvider, credentialsProvider, guestProvider],
    ];

    for (const useDatabaseAdapter of [true, false]) {
      for (const providers of providerSets) {
        const strategy = resolveSessionStrategy({ useDatabaseAdapter, providers });
        if (hasCredentialsProvider(providers)) {
          expect(strategy, `providers: ${providers.map((p) => (p as { id: string }).id)}`).toBe(
            "jwt"
          );
        }
      }
    }
  });
});

describe("hasCredentialsProvider", () => {
  it("detects a provider passed as a factory function", () => {
    // Auth.js accepts `providers: [Credentials]` as well as `[Credentials({})]`.
    expect(
      hasCredentialsProvider([(() => credentialsProvider) as unknown as Providers[number]])
    ).toBe(true);
  });

  it("is false for an OAuth-only list", () => {
    expect(hasCredentialsProvider([oauthProvider, emailProvider])).toBe(false);
  });
});

/**
 * The checks above use hand-built provider objects. This one reads the real
 * provider array so a rename or a refactor there cannot silently drift away
 * from the invariant.
 */
describe("the live Auth.js provider list", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  const mockEnv = (overrides: Record<string, boolean>) => {
    vi.doMock("@/env", () => ({
      env: {
        NEXT_PUBLIC_FEATURE_DATABASE_ENABLED: true,
        NEXT_PUBLIC_FEATURE_AUTH_GUEST_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_GOOGLE_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_TWITTER_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_DISCORD_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_GITHUB_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_GITLAB_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_BITBUCKET_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_CREDENTIALS_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_RESEND_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_VERCEL_ENABLED: false,
        ...overrides,
      },
    }));
    // auth-service reaches back into @/server/auth, which boots NextAuth.
    vi.doMock("@/server/services/auth-service", () => ({
      AuthService: { validateCredentials: vi.fn() },
    }));
  };

  it("is credentials-bearing, and so forced onto jwt, in the standard database config", async () => {
    // DATABASE_URL + APP_SECRET turns Payload on, which turns credentials on.
    mockEnv({
      NEXT_PUBLIC_FEATURE_AUTH_CREDENTIALS_ENABLED: true,
      NEXT_PUBLIC_FEATURE_AUTH_GITHUB_ENABLED: true,
    });

    const { providers } = await import("@/server/auth-js/auth-providers.config");
    const { hasCredentialsProvider: hasCredentials, resolveSessionStrategy: resolve } =
      await import("@/server/auth-js/session-strategy");

    expect(hasCredentials(providers)).toBe(true);
    expect(resolve({ useDatabaseAdapter: true, providers })).toBe("jwt");
  });

  it("stays on the database strategy for an OAuth-only deployment", async () => {
    mockEnv({ NEXT_PUBLIC_FEATURE_AUTH_GITHUB_ENABLED: true });

    const { providers } = await import("@/server/auth-js/auth-providers.config");
    const { resolveSessionStrategy: resolve } = await import("@/server/auth-js/session-strategy");

    expect(resolve({ useDatabaseAdapter: true, providers })).toBe("database");
  });
});

/**
 * The checks above prove the rule. This one proves `src/server/auth.ts` applies
 * it, by capturing the config object it hands to NextAuth. Without this, a
 * revert to `strategy: shouldUseDatabaseAdapter ? "database" : "jwt"` would
 * leave every test above green.
 */
describe("the config handed to NextAuth", () => {
  const DRIZZLE_ADAPTER = { __adapter: "drizzle" };

  const loadAuth = async (envOverrides: Record<string, boolean>) => {
    vi.resetModules();

    vi.doMock("@/env", () => ({
      env: {
        NEXT_PUBLIC_FEATURE_DATABASE_ENABLED: true,
        NEXT_PUBLIC_FEATURE_AUTH_GUEST_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_GOOGLE_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_TWITTER_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_DISCORD_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_GITHUB_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_GITLAB_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_BITBUCKET_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_CREDENTIALS_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_RESEND_ENABLED: false,
        NEXT_PUBLIC_FEATURE_AUTH_VERCEL_ENABLED: false,
        AUTH_SECRET: "test-secret",
        ...envOverrides,
      },
    }));
    vi.doMock("@/config/features-config", () => ({
      buildTimeFeatures: { AUTH_ENABLED: true },
    }));
    vi.doMock("@/server/db", () => ({ db: { query: {} } }));
    vi.doMock("@auth/drizzle-adapter", () => ({ DrizzleAdapter: () => DRIZZLE_ADAPTER }));
    vi.doMock("@/server/services/auth-service", () => ({
      AuthService: { validateCredentials: vi.fn() },
    }));

    const captured: { config?: Record<string, any> } = {};
    vi.doMock("next-auth", () => ({
      default: (config: Record<string, any>) => {
        captured.config = config;
        return {
          auth: vi.fn(),
          handlers: {},
          signIn: vi.fn(),
          signOut: vi.fn(),
          unstable_update: vi.fn(),
        };
      },
    }));

    await import("@/server/auth");
    return captured.config as Record<string, any>;
  };

  it("pairs jwt sessions with the Drizzle adapter when credentials are on", async () => {
    const config = await loadAuth({
      NEXT_PUBLIC_FEATURE_AUTH_CREDENTIALS_ENABLED: true,
      NEXT_PUBLIC_FEATURE_AUTH_GITHUB_ENABLED: true,
    });

    expect(config.session.strategy).toBe("jwt");
    // Acceptance criterion 3: user and account persistence must survive.
    expect(config.adapter).toBe(DRIZZLE_ADAPTER);
  });

  it("leaves an OAuth-only deployment on database sessions", async () => {
    const config = await loadAuth({ NEXT_PUBLIC_FEATURE_AUTH_GITHUB_ENABLED: true });

    expect(config.session.strategy).toBe("database");
    expect(config.adapter).toBe(DRIZZLE_ADAPTER);
  });

  it("keeps the session maxAge from auth.config.ts", async () => {
    const config = await loadAuth({ NEXT_PUBLIC_FEATURE_AUTH_CREDENTIALS_ENABLED: true });

    expect(config.session.maxAge).toBe(30 * 24 * 60 * 60);
  });
});
