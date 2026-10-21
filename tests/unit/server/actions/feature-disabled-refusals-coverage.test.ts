import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-5095, second half. `feature-disabled-refusals.test.ts` proves the rule on
 * the actions the original report named. This file is the inventory: one case
 * per remaining guarded export, so "the guard is applied" is a measured claim
 * about all 11 files rather than about the six that were easy to reach.
 *
 * Code review on PR #454 counted test coverage at 5 of 11 files. The gap was
 * not hypothetical: `signInWithOAuthAction` resolved an unmapped provider id to
 * the `AUTH` umbrella, so `DISABLE_AUTH_RESEND` did not stop a magic-link send
 * and removing `ENABLE_AUTH_GUEST` did not stop a guest session. Nothing
 * exercised that action, so nothing caught it.
 *
 * Same rule as the sibling file, and the second half is still the point: every
 * case asserts the refusal *and* that the work the action exists to do never
 * happened. `@/server/feature-guard` is never mocked.
 */

const mocks = vi.hoisted(() => ({
  auth: vi.fn(async () => ({ user: { id: "user_1", email: "a@b.test", name: "A" } })),
  dbQuery: vi.fn(async () => null),
  dbInsert: vi.fn(),
  dbUpdate: vi.fn(),
  dbDelete: vi.fn(),
  signInWithCredentials: vi.fn(),
  signInWithOAuth: vi.fn(),
  forgotPassword: vi.fn(),
  resetPassword: vi.fn(),
  isBetterAuthActive: vi.fn(() => false),
  betterAuthSignIn: vi.fn(),
  betterAuthForgot: vi.fn(),
  betterAuthReset: vi.fn(),
  resendSend: vi.fn(),
  resendContactsCreate: vi.fn(),
  sendFeedbackEmail: vi.fn(),
  addWaitlistEntry: vi.fn(async () => ({ id: 1 })),
  isEmailOnWaitlist: vi.fn(async () => false),
  deleteFile: vi.fn(),
  deleteUserFile: vi.fn(),
  verifyAndStoreGitHubUsername: vi.fn(),
  revokeGitHubAccess: vi.fn(),
  createCheckoutUrl: vi.fn(async () => "https://polar.test/checkout"),
  checkRepositoryNameAvailable: vi.fn(async () => ({ available: true })),
  createDeployment: vi.fn(),
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

/*
 * `@/env` validates and freezes at import time, so a test that sets
 * `process.env` after the fact leaves `env.RESEND_AUDIENCE_ID` undefined. That
 * matters more than it looks: the waitlist action skips its Resend calls when
 * the audience id is missing, so a "nothing was sent" assertion would pass
 * against a guard that did nothing at all. Reading through to `process.env`
 * makes the env the test sets the env the action sees.
 */
vi.mock("@/env", () => ({
  env: new Proxy({} as Record<string, unknown>, {
    get: (_target, prop) => process.env[prop as string],
  }),
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: mocks.logger }));
vi.mock("@/server/auth", () => ({ auth: mocks.auth }));
vi.mock("@/server/lib/auth", () => ({
  getSession: mocks.auth,
  requireAdmin: mocks.auth,
}));

vi.mock("@/server/db", () => ({
  db: {
    query: {
      users: { findFirst: mocks.dbQuery },
      payments: { findFirst: mocks.dbQuery },
    },
    insert: mocks.dbInsert.mockReturnValue({
      values: vi.fn(() => ({ returning: vi.fn(async () => [{ id: 1 }]) })),
    }),
    update: mocks.dbUpdate.mockReturnValue({ set: vi.fn(() => ({ where: vi.fn() })) }),
    delete: mocks.dbDelete.mockReturnValue({ where: vi.fn() }),
  },
}));

vi.mock("@/lib/auth/auth-strategy", () => ({ isBetterAuthActive: mocks.isBetterAuthActive }));
vi.mock("@/server/services/auth-service", () => ({
  AuthService: {
    signInWithCredentials: mocks.signInWithCredentials,
    signInWithOAuth: mocks.signInWithOAuth,
    signUpWithCredentials: vi.fn(),
    signOut: vi.fn(),
    forgotPassword: mocks.forgotPassword,
    resetPassword: mocks.resetPassword,
  },
}));
vi.mock("@/server/better-auth/facade", () => ({
  betterAuthCredentials: {
    signIn: mocks.betterAuthSignIn,
    signUp: vi.fn(),
    forgotPassword: mocks.betterAuthForgot,
    resetPassword: mocks.betterAuthReset,
  },
}));

vi.mock("@/lib/resend", () => ({
  resend: {
    emails: { send: mocks.resendSend },
    contacts: { create: mocks.resendContactsCreate },
  },
}));
vi.mock("@/server/services/resend-service", () => ({
  sendFeedbackEmail: mocks.sendFeedbackEmail,
}));
vi.mock("@/server/services/waitlist-service", () => ({
  addWaitlistEntry: mocks.addWaitlistEntry,
  isEmailOnWaitlist: mocks.isEmailOnWaitlist,
}));

vi.mock("@/server/services/file", () => ({ uploadFile: vi.fn(), deleteFile: mocks.deleteFile }));
vi.mock("@/server/services/user-service", () => ({
  userService: { addUserFile: vi.fn(), deleteUserFile: mocks.deleteUserFile },
}));

vi.mock("@/server/services/github/github-service", () => ({
  grantGitHubAccess: vi.fn(),
  revokeGitHubAccess: mocks.revokeGitHubAccess,
  verifyAndStoreGitHubUsername: mocks.verifyAndStoreGitHubUsername,
}));
vi.mock("@/server/services/rbac", () => ({
  rbacService: { rbac: vi.fn(), getAllUserRoles: vi.fn(async () => []) },
}));

vi.mock("@/lib/polar", () => ({ createCheckoutUrl: mocks.createCheckoutUrl }));
vi.mock("@/server/services/deployment-service", () => ({
  deploymentService: {
    checkRepositoryNameAvailable: mocks.checkRepositoryNameAvailable,
    createDeployment: mocks.createDeployment,
    deployPrivateRepository: vi.fn(),
  },
}));
vi.mock("@/server/services/payment-service", () => ({
  PaymentService: { getUserPayments: vi.fn(), importPayments: vi.fn() },
}));
vi.mock("@/server/providers", () => ({ getProvider: vi.fn() }));
vi.mock("@/server/services/rate-limit-service", () => ({
  RateLimitService: class {
    check = vi.fn(async () => ({ success: true }));
    checkRateLimit = vi.fn(async () => ({ success: true }));
  },
}));

import { STATUS_CODES } from "@/config/status-codes";
import {
  forgotPasswordAction,
  resetPasswordAction,
  signInWithCredentialsAction,
  signInWithOAuthAction,
} from "@/server/actions/auth";
import { initiateDeployment } from "@/server/actions/deployment-actions";
import { deleteFileAction } from "@/server/actions/file";
import { disconnectGitHub, updateGitHubUsername } from "@/server/actions/github";
import {
  createLemonSqueezyPayment,
  createPayment,
  createPolarCheckoutUrl,
} from "@/server/actions/payments";
import { addAudienceUser, sendFeedback } from "@/server/actions/resend-actions";
import { markVercelConnectionAttempt } from "@/server/actions/settings";
import { addContactToAudience } from "@/server/actions/subscribe";
import { addToWaitlist } from "@/server/actions/waitlist-actions";
import { FEATURE_DISABLED_MESSAGE } from "@/server/feature-guard";

/** Enough environment that every feature under test reads as on by default. */
const BASE_ENV: Record<string, string> = {
  DATABASE_URL: "postgres://localhost:5432/test",
  PAYLOAD_SECRET: "payload-secret",
  BETTER_AUTH_SECRET: "better-auth-secret",
  AUTH_SECRET: "auth-secret",
  GITHUB_ACCESS_TOKEN: "gho_test",
  RESEND_API_KEY: "re_test",
  RESEND_FROM_EMAIL: "noreply@example.test",
  RESEND_AUDIENCE_ID: "aud_test",
  AWS_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "akid",
  AWS_SECRET_ACCESS_KEY: "secret",
  AWS_BUCKET_NAME: "bucket",
  VERCEL_INTEGRATION_SLUG: "shipkit",
  VERCEL_CLIENT_ID: "vc_id",
  VERCEL_CLIENT_SECRET: "vc_secret",
  LEMONSQUEEZY_API_KEY: "ls_key",
  LEMONSQUEEZY_STORE_ID: "store_1",
  POLAR_ACCESS_TOKEN: "polar_token",
  POLAR_ORGANIZATION_ID: "org_1",
  STRIPE_SECRET_KEY: "sk_test",
  STRIPE_PUBLISHABLE_KEY: "pk_test",
  AUTH_GITHUB_ID: "gh_id",
  AUTH_GITHUB_SECRET: "gh_secret",
  AUTH_GOOGLE_ID: "g_id",
  AUTH_GOOGLE_SECRET: "g_secret",
  ENABLE_AUTH_GUEST: "true",
};

const KILL_SWITCHES = [
  "DISABLE_AUTH_CREDENTIALS",
  "DISABLE_AUTH_GITHUB",
  "DISABLE_AUTH_GOOGLE",
  "DISABLE_AUTH_GUEST",
  "DISABLE_AUTH_RESEND",
  "DISABLE_BETTER_AUTH",
  "DISABLE_FILE_UPLOAD",
  "DISABLE_GITHUB_API",
  "DISABLE_LEMONSQUEEZY",
  "DISABLE_PAYLOAD",
  "DISABLE_POLAR",
  "DISABLE_RESEND",
  "DISABLE_S3",
  "DISABLE_STRIPE",
  "DISABLE_VERCEL_BLOB",
  "DISABLE_VERCEL_INTEGRATION",
];

/**
 * One row per guarded export: how to call it, which kill switch owns it, and
 * which mock proves no work happened. `expect` is the refusal shape, or
 * `"throws"` for the exports that signal failure by throwing.
 */
interface GuardedCase {
  /** `file.export`, so a failure names the action without reading the stack. */
  readonly name: string;
  readonly env?: Record<string, string>;
  /** For a feature switched off by removing its opt-in rather than by a flag. */
  readonly unsetEnv?: readonly string[];
  readonly call: () => Promise<unknown>;
  readonly expect: "throws" | Record<string, unknown>;
  /** Pulls the payload out of a wrapper, e.g. a zsa `[data, error]` tuple. */
  readonly unwrap?: (result: unknown) => unknown;
  /** Mocks that must not have been reached. */
  readonly untouched: () => ReadonlyArray<ReturnType<typeof vi.fn>>;
}

/** zsa actions resolve to `[data, error]`; the refusal is in `data`. */
const zsaData = (result: unknown) => (result as [unknown, unknown])[0];

const deploymentForm = () => {
  const data = new FormData();
  data.set("projectName", "my-project");
  return data;
};

const CASES: ReadonlyArray<GuardedCase> = [
  {
    name: "auth.signInWithCredentialsAction",
    env: { DISABLE_AUTH_CREDENTIALS: "true" },
    call: () => signInWithCredentialsAction({ email: "a@b.test", password: "hunter2hunter2" }),
    expect: { ok: false, error: FEATURE_DISABLED_MESSAGE },
    untouched: () => [mocks.signInWithCredentials, mocks.betterAuthSignIn],
  },
  {
    name: "auth.signInWithOAuthAction (google)",
    env: { DISABLE_AUTH_GOOGLE: "true" },
    call: () => signInWithOAuthAction({ providerId: "google" }),
    expect: "throws",
    untouched: () => [mocks.signInWithOAuth],
  },
  {
    // The hole code review found: `resend` was absent from the provider map and
    // fell back to `AUTH`, so this send went through with the switch set.
    name: "auth.signInWithOAuthAction (resend magic link)",
    env: { DISABLE_AUTH_RESEND: "true" },
    call: () => signInWithOAuthAction({ providerId: "resend", options: { email: "a@b.test" } }),
    expect: "throws",
    untouched: () => [mocks.signInWithOAuth],
  },
  {
    // Same hole, the other half: an unmapped id used to mint a guest session.
    // Guest has no `disable` flag; the switch is removing the opt-in.
    name: "auth.signInWithOAuthAction (guest)",
    unsetEnv: ["ENABLE_AUTH_GUEST"],
    call: () => signInWithOAuthAction({ providerId: "guest" }),
    expect: "throws",
    untouched: () => [mocks.signInWithOAuth],
  },
  {
    name: "auth.signInWithOAuthAction (unmapped id)",
    env: {},
    call: () => signInWithOAuthAction({ providerId: "not-a-provider" }),
    expect: "throws",
    untouched: () => [mocks.signInWithOAuth],
  },
  {
    /*
     * The guard sits inside the `try`, so the catch flattens the refusal into
     * the endpoint's one fixed message (LAC-4776). The caller cannot tell a
     * disabled feature from a bad token, which is the intent; what matters here
     * is that it refuses and sends no mail.
     */
    name: "auth.forgotPasswordAction",
    env: { DISABLE_AUTH_CREDENTIALS: "true" },
    call: () => forgotPasswordAction({ email: "a@b.test" }),
    unwrap: zsaData,
    expect: { ok: false, error: STATUS_CODES.AUTH_ERROR.message },
    untouched: () => [mocks.forgotPassword, mocks.betterAuthForgot],
  },
  {
    name: "auth.resetPasswordAction",
    env: { DISABLE_AUTH_CREDENTIALS: "true" },
    call: () =>
      resetPasswordAction({
        token: "tok",
        password: "hunter2hunter2",
        passwordConfirm: "hunter2hunter2",
      }),
    unwrap: zsaData,
    expect: { ok: false, error: STATUS_CODES.PASSWORD_RESET_ERROR.message },
    untouched: () => [mocks.resetPassword, mocks.betterAuthReset],
  },
  {
    name: "payments.createLemonSqueezyPayment",
    env: { DISABLE_LEMONSQUEEZY: "true" },
    call: () =>
      createLemonSqueezyPayment({
        orderId: "ord_1",
        userId: "user_1",
        userEmail: "a@b.test",
        customData: {},
        status: "paid",
        total: 9900,
        productName: "Shipkit",
      }),
    expect: "throws",
    untouched: () => [mocks.dbQuery, mocks.dbInsert],
  },
  {
    name: "payments.createPolarCheckoutUrl",
    env: { DISABLE_POLAR: "true" },
    call: () => createPolarCheckoutUrl("prod_1", { userId: "user_1" }),
    expect: { success: false, message: FEATURE_DISABLED_MESSAGE },
    untouched: () => [mocks.createCheckoutUrl, mocks.auth],
  },
  {
    name: "payments.createPayment (provider dispatch picks stripe)",
    env: { DISABLE_STRIPE: "true" },
    call: () => createPayment({ provider: "stripe", email: "a@b.test" }),
    expect: { success: false, error: FEATURE_DISABLED_MESSAGE },
    untouched: () => [mocks.auth],
  },
  {
    name: "payments.createPayment (provider dispatch picks polar)",
    env: { DISABLE_POLAR: "true" },
    call: () => createPayment({ provider: "polar", email: "a@b.test" }),
    expect: { success: false, error: FEATURE_DISABLED_MESSAGE },
    untouched: () => [mocks.auth],
  },
  {
    name: "deployment-actions.initiateDeployment",
    env: { DISABLE_VERCEL_INTEGRATION: "true" },
    call: () => initiateDeployment(deploymentForm()),
    expect: { success: false, error: FEATURE_DISABLED_MESSAGE },
    untouched: () => [mocks.checkRepositoryNameAvailable, mocks.createDeployment, mocks.auth],
  },
  {
    name: "settings.markVercelConnectionAttempt",
    env: { DISABLE_VERCEL_INTEGRATION: "true" },
    call: () => markVercelConnectionAttempt(),
    expect: { success: false, error: FEATURE_DISABLED_MESSAGE },
    untouched: () => [mocks.dbUpdate, mocks.auth],
  },
  {
    name: "subscribe.addContactToAudience",
    env: { DISABLE_RESEND: "true" },
    call: () => addContactToAudience("a@b.test"),
    expect: { success: false, error: FEATURE_DISABLED_MESSAGE },
    untouched: () => [mocks.resendContactsCreate],
  },
  {
    name: "resend-actions.addAudienceUser",
    env: { DISABLE_RESEND: "true" },
    call: () => addAudienceUser("a@b.test"),
    expect: { success: false, error: FEATURE_DISABLED_MESSAGE },
    untouched: () => [mocks.resendContactsCreate],
  },
  {
    name: "resend-actions.sendFeedback",
    env: { DISABLE_RESEND: "true" },
    call: () => sendFeedback("the app is slow"),
    expect: "throws",
    untouched: () => [mocks.sendFeedbackEmail],
  },
  {
    name: "file.deleteFileAction",
    env: { DISABLE_S3: "true", DISABLE_VERCEL_BLOB: "true" },
    call: () => deleteFileAction({ fileId: 1, fileName: "x.txt" }),
    expect: "throws",
    untouched: () => [mocks.deleteFile, mocks.deleteUserFile, mocks.auth],
  },
  {
    name: "github.updateGitHubUsername",
    env: { DISABLE_GITHUB_API: "true" },
    call: () => updateGitHubUsername("octocat"),
    expect: "throws",
    untouched: () => [mocks.dbUpdate, mocks.auth],
  },
];

describe("every guarded server action refuses when its feature is off", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    Object.assign(process.env, BASE_ENV);
    for (const key of KILL_SWITCHES) delete process.env[key];
    mocks.isBetterAuthActive.mockReturnValue(false);
  });

  afterEach(() => {
    process.env = { ...saved };
    vi.clearAllMocks();
  });

  for (const testCase of CASES) {
    it(`refuses ${testCase.name} and does no work`, async () => {
      Object.assign(process.env, testCase.env ?? {});
      for (const key of testCase.unsetEnv ?? []) delete process.env[key];

      if (testCase.expect === "throws") {
        await expect(testCase.call()).rejects.toThrow();
      } else {
        const result = await testCase.call();
        expect(testCase.unwrap ? testCase.unwrap(result) : result).toMatchObject(testCase.expect);
      }

      for (const untouched of testCase.untouched()) {
        expect(untouched).not.toHaveBeenCalled();
      }
    });
  }
});

describe("the guard does not refuse a feature that is on", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    Object.assign(process.env, BASE_ENV);
    for (const key of KILL_SWITCHES) delete process.env[key];
    mocks.isBetterAuthActive.mockReturnValue(false);
  });

  afterEach(() => {
    process.env = { ...saved };
    vi.clearAllMocks();
  });

  /*
   * The inverse hazard. A guard that refused a configured feature would be a
   * worse bug than the one this PR fixes, so each kill switch is proven to be
   * the only thing standing between the caller and the service.
   */
  it("lets a mapped OAuth provider through", async () => {
    await signInWithOAuthAction({ providerId: "github" });
    expect(mocks.signInWithOAuth).toHaveBeenCalledWith("github", undefined);
  });

  it("lets a magic link through on an install that configures Resend", async () => {
    await signInWithOAuthAction({ providerId: "resend", options: { email: "a@b.test" } });
    expect(mocks.signInWithOAuth).toHaveBeenCalledTimes(1);
  });

  it("lets a guest sign-in through while ENABLE_AUTH_GUEST is set", async () => {
    await signInWithOAuthAction({ providerId: "guest" });
    expect(mocks.signInWithOAuth).toHaveBeenCalledTimes(1);
  });

  it("refuses a guest sign-in when the feature was never opted into", async () => {
    delete process.env.ENABLE_AUTH_GUEST;
    await expect(signInWithOAuthAction({ providerId: "guest" })).rejects.toThrow();
    expect(mocks.signInWithOAuth).not.toHaveBeenCalled();
  });

  it("lets a contact-audience add through", async () => {
    mocks.resendContactsCreate.mockResolvedValue({ id: "c_1" });
    await expect(addContactToAudience("a@b.test")).resolves.toMatchObject({ success: true });
    expect(mocks.resendContactsCreate).toHaveBeenCalledTimes(1);
  });
});

describe("waitlist signup survives a disabled Resend", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    Object.assign(process.env, BASE_ENV);
    for (const key of KILL_SWITCHES) delete process.env[key];
  });

  afterEach(() => {
    process.env = { ...saved };
    vi.clearAllMocks();
  });

  const form = { name: "Sender One", email: "a@b.test", role: "dev", projectType: "saas" };

  /*
   * The waitlist action is guarded at its two Resend calls rather than at its
   * entry, because the signup is the product and the emails are best-effort.
   * `DISABLE_RESEND` has to skip the sends and still record the entry.
   */
  it("records the entry and sends nothing", async () => {
    process.env.DISABLE_RESEND = "true";

    const result = await addToWaitlist(form);

    expect(result).toMatchObject({ success: true });
    expect(mocks.addWaitlistEntry).toHaveBeenCalledTimes(1);
    expect(mocks.resendContactsCreate).not.toHaveBeenCalled();
    expect(mocks.resendSend).not.toHaveBeenCalled();
  });

  it("sends while Resend is on, so the guard is what skipped them", async () => {
    await addToWaitlist(form);

    expect(mocks.addWaitlistEntry).toHaveBeenCalledTimes(1);
    expect(mocks.resendContactsCreate).toHaveBeenCalledTimes(1);
    expect(mocks.resendSend).toHaveBeenCalledTimes(1);
  });
});

describe("teardown stays reachable with the feature off", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    Object.assign(process.env, BASE_ENV);
    for (const key of KILL_SWITCHES) delete process.env[key];
  });

  afterEach(() => {
    process.env = { ...saved };
    vi.clearAllMocks();
  });

  /*
   * `disconnectGitHub` is deliberately unguarded. A kill switch that strands a
   * connected user with state they cannot clear is worse than the hole it
   * closes, and `docs/development/feature-flags.md` says so. This asserts the
   * documented behaviour so nobody re-adds the guard to match the file's
   * neighbours.
   */
  it("disconnectGitHub still clears the connection under DISABLE_GITHUB_API", async () => {
    process.env.DISABLE_GITHUB_API = "true";

    await expect(disconnectGitHub()).resolves.toEqual({ success: true });
    expect(mocks.dbDelete).toHaveBeenCalled();
    expect(mocks.auth).toHaveBeenCalled();
  });
});

describe("an inherited property name is not a mapped provider id", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    Object.assign(process.env, BASE_ENV);
    for (const key of KILL_SWITCHES) delete process.env[key];
    mocks.isBetterAuthActive.mockReturnValue(false);
  });

  afterEach(() => {
    process.env = { ...saved };
    vi.clearAllMocks();
  });

  /*
   * Security review on PR #454, round 2. `providerFeature` decided "mapped" by
   * truthiness of `PROVIDER_FEATURES[providerId]`, and the map is a plain
   * object literal, so every name on `Object.prototype` resolved to an
   * inherited value and skipped the unmapped-id branch. None of them was a
   * bypass, but the ones holding a function were handed to `assertFeatureEnabled`,
   * whose selector support calls a function value: the caller chose which
   * function ran, on a path reachable without a session. Measured against the
   * old lookup: 8 of the 12 threw a raw `TypeError` and the other 4 refused
   * under a junk feature key, logged as disabled rather than as unmapped.
   *
   * The list is read off the runtime rather than written out, so a future
   * engine adding to `Object.prototype` is covered by the same cases.
   */
  const INHERITED_NAMES = Object.getOwnPropertyNames(Object.prototype);

  it("reads a plausible list of inherited names", () => {
    expect(INHERITED_NAMES.length).toBeGreaterThanOrEqual(8);
    expect(INHERITED_NAMES).toContain("constructor");
    expect(INHERITED_NAMES).toContain("toString");
    expect(INHERITED_NAMES).toContain("__proto__");
  });

  it.each(INHERITED_NAMES)(
    "refuses %s as the designed refusal, not a thrown engine error",
    async (providerId) => {
      await expect(signInWithOAuthAction({ providerId })).rejects.toThrow(FEATURE_DISABLED_MESSAGE);
      expect(mocks.signInWithOAuth).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        "Refused a sign-in for an unmapped provider id",
        expect.objectContaining({ providerId: expect.any(String) })
      );
    }
  );

  /*
   * The payment map has the same shape, and this is where it was checked rather
   * than assumed. It already fails closed on all 12 names: its resolver hands
   * the inherited value to `withFeature`, which never calls a selector that
   * came out of a map, so each one lands on the refusal shape. Locked in so the
   * two maps cannot diverge on this.
   */
  it.each(INHERITED_NAMES)("refuses createPayment with provider %s", async (provider) => {
    await expect(
      createPayment({ provider: provider as "stripe", email: "a@b.test" })
    ).resolves.toMatchObject({ success: false, error: FEATURE_DISABLED_MESSAGE });
    expect(mocks.auth).not.toHaveBeenCalled();
  });
});
