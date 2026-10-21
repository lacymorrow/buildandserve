import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-5095. `DISABLE_<FEATURE>` hid the UI and left the server action behind it
 * callable by anyone who could POST a server action id.
 *
 * The rule this file enforces is "refused, with no side effect". Every case
 * asserts both: the action returns or throws a refusal, *and* the service it
 * would have called was never reached. The second half is the point. LAC-5048
 * survived its own tests because the thing being bypassed was mocked away, so a
 * test that only checks the return value would pass against an action that
 * charged a card first and refused afterwards.
 *
 * `@/server/feature-guard` is never mocked here. The guard evaluates the real
 * feature table against a real `process.env`.
 */

const mocks = vi.hoisted(() => ({
  auth: vi.fn(async () => ({ user: { id: "user_1", email: "a@b.test" } })),
  grantGitHubAccess: vi.fn(),
  revokeGitHubAccess: vi.fn(),
  verifyAndStoreGitHubUsername: vi.fn(),
  signUpWithCredentials: vi.fn(),
  signInWithCredentials: vi.fn(),
  signInWithOAuth: vi.fn(),
  isBetterAuthActive: vi.fn(() => false),
  betterAuthSignUp: vi.fn(),
  betterAuthSignIn: vi.fn(),
  resendSend: vi.fn(),
  resendContactsCreate: vi.fn(),
  uploadFile: vi.fn(),
  deleteFile: vi.fn(),
  addUserFile: vi.fn(),
  checkRepositoryNameAvailable: vi.fn(),
  deployPrivateRepositoryService: vi.fn(),
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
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
    query: { users: { findFirst: vi.fn(async () => null) } },
    update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn() })) })),
    delete: vi.fn(() => ({ where: vi.fn() })),
  },
}));

vi.mock("@/server/services/github/github-service", () => ({
  grantGitHubAccess: mocks.grantGitHubAccess,
  revokeGitHubAccess: mocks.revokeGitHubAccess,
  verifyAndStoreGitHubUsername: mocks.verifyAndStoreGitHubUsername,
}));
vi.mock("@/server/services/rbac", () => ({
  rbacService: { getAllUserRoles: vi.fn(async () => []) },
}));

vi.mock("@/lib/auth/auth-strategy", () => ({ isBetterAuthActive: mocks.isBetterAuthActive }));
vi.mock("@/server/services/auth-service", () => ({
  AuthService: {
    signUpWithCredentials: mocks.signUpWithCredentials,
    signInWithCredentials: mocks.signInWithCredentials,
    signInWithOAuth: mocks.signInWithOAuth,
    signOut: vi.fn(),
    forgotPassword: vi.fn(),
    resetPassword: vi.fn(),
  },
}));
vi.mock("@/server/better-auth/facade", () => ({
  betterAuthCredentials: {
    signUp: mocks.betterAuthSignUp,
    signIn: mocks.betterAuthSignIn,
    forgotPassword: vi.fn(),
    resetPassword: vi.fn(),
  },
}));

vi.mock("@/lib/resend", () => ({
  resend: {
    emails: { send: mocks.resendSend },
    contacts: { create: mocks.resendContactsCreate },
  },
}));

vi.mock("@/server/services/file", () => ({
  uploadFile: mocks.uploadFile,
  deleteFile: mocks.deleteFile,
}));
vi.mock("@/server/services/user-service", () => ({
  userService: { addUserFile: mocks.addUserFile, deleteUserFile: vi.fn() },
}));

vi.mock("@/server/services/deployment-service", () => ({
  deploymentService: {
    checkRepositoryNameAvailable: mocks.checkRepositoryNameAvailable,
    deployPrivateRepository: mocks.deployPrivateRepositoryService,
    createDeployment: vi.fn(),
  },
}));

import { signUpWithCredentialsAction } from "@/server/actions/auth";
import { submitContactForm } from "@/server/actions/contact";
import { deployPrivateRepository } from "@/server/actions/deploy-private-repo";
import { uploadFileAction } from "@/server/actions/file";
import { connectGitHub, verifyGitHubUsername } from "@/server/actions/github";
import { FEATURE_DISABLED_MESSAGE } from "@/server/feature-guard";

const BASE_ENV = {
  DATABASE_URL: "postgres://localhost:5432/test",
  PAYLOAD_SECRET: "payload-secret",
  BETTER_AUTH_SECRET: "better-auth-secret",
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
};

const KILL_SWITCHES = [
  "DISABLE_AUTH_CREDENTIALS",
  "DISABLE_BETTER_AUTH",
  "DISABLE_GITHUB_API",
  "DISABLE_PAYLOAD",
  "DISABLE_RESEND",
  "DISABLE_S3",
  "DISABLE_VERCEL_BLOB",
  "DISABLE_VERCEL_INTEGRATION",
];

describe("a disabled feature refuses its server action", () => {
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

  describe("DISABLE_AUTH_CREDENTIALS", () => {
    const form = () => {
      const data = new FormData();
      data.set("email", "attacker@example.test");
      data.set("password", "hunter2hunter2");
      return data;
    };

    it("lets sign-up through while the feature is on", async () => {
      mocks.signUpWithCredentials.mockResolvedValue({ ok: true, user: { id: "u1" } });

      const result = await signUpWithCredentialsAction({}, form());

      expect(mocks.signUpWithCredentials).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ ok: true });
    });

    it("refuses sign-up and never creates the user", async () => {
      process.env.DISABLE_AUTH_CREDENTIALS = "true";

      const result = await signUpWithCredentialsAction({}, form());

      expect(result).toEqual({ ok: false, error: FEATURE_DISABLED_MESSAGE });
      expect(mocks.signUpWithCredentials).not.toHaveBeenCalled();
      expect(mocks.betterAuthSignUp).not.toHaveBeenCalled();
    });

    it("guards the Better Auth path on DISABLE_BETTER_AUTH, not the Auth.js switch", async () => {
      mocks.isBetterAuthActive.mockReturnValue(true);
      // The Auth.js kill switch must not take down a Better Auth deployment.
      process.env.DISABLE_AUTH_CREDENTIALS = "true";
      mocks.betterAuthSignUp.mockResolvedValue({ ok: true });

      await expect(signUpWithCredentialsAction({}, form())).resolves.toMatchObject({ ok: true });
      expect(mocks.betterAuthSignUp).toHaveBeenCalledTimes(1);

      process.env.DISABLE_BETTER_AUTH = "true";
      mocks.betterAuthSignUp.mockClear();

      await expect(signUpWithCredentialsAction({}, form())).resolves.toEqual({
        ok: false,
        error: FEATURE_DISABLED_MESSAGE,
      });
      expect(mocks.betterAuthSignUp).not.toHaveBeenCalled();
    });
  });

  describe("DISABLE_GITHUB_API", () => {
    it("refuses connectGitHub and never grants repo access", async () => {
      process.env.DISABLE_GITHUB_API = "true";

      await expect(connectGitHub()).rejects.toThrow(FEATURE_DISABLED_MESSAGE);
      expect(mocks.grantGitHubAccess).not.toHaveBeenCalled();
      // Refused before the session read, so not even an auth lookup happened.
      expect(mocks.auth).not.toHaveBeenCalled();
    });

    it("refuses verifyGitHubUsername and never writes the username", async () => {
      process.env.DISABLE_GITHUB_API = "true";

      await expect(verifyGitHubUsername("attacker")).rejects.toThrow(FEATURE_DISABLED_MESSAGE);
      expect(mocks.verifyAndStoreGitHubUsername).not.toHaveBeenCalled();
    });
  });

  describe("DISABLE_RESEND", () => {
    const form = () => {
      const data = new FormData();
      data.set("name", "Sender");
      data.set("contactInfo", "sender@example.test");
      data.set("message", "a message long enough for the schema");
      data.set("newsletter", "false");
      return data;
    };

    it("sends while the feature is on", async () => {
      mocks.resendSend.mockResolvedValue({ id: "email_1" });

      await expect(submitContactForm(form())).resolves.toMatchObject({ success: true });
      expect(mocks.resendSend).toHaveBeenCalledTimes(1);
    });

    it("refuses the contact form and never sends mail", async () => {
      process.env.DISABLE_RESEND = "true";

      await expect(submitContactForm(form())).resolves.toEqual({
        success: false,
        error: FEATURE_DISABLED_MESSAGE,
      });
      expect(mocks.resendSend).not.toHaveBeenCalled();
    });
  });

  describe("DISABLE_S3 and DISABLE_VERCEL_BLOB", () => {
    const form = () => {
      const data = new FormData();
      data.set("file", new File(["x"], "x.txt", { type: "text/plain" }));
      return data;
    };

    it("refuses an upload when no store is left and never writes a file", async () => {
      process.env.DISABLE_S3 = "true";
      process.env.DISABLE_VERCEL_BLOB = "true";

      await expect(uploadFileAction(form())).rejects.toThrow(FEATURE_DISABLED_MESSAGE);
      expect(mocks.uploadFile).not.toHaveBeenCalled();
      expect(mocks.addUserFile).not.toHaveBeenCalled();
    });

    it("still allows an upload while one store is configured", async () => {
      process.env.DISABLE_S3 = "true";
      process.env.VERCEL_BLOB_READ_WRITE_TOKEN = "blob_token";
      mocks.uploadFile.mockResolvedValue({ fileName: "x.txt", url: "https://blob/x.txt" });
      mocks.addUserFile.mockResolvedValue({ id: 1 });

      await expect(uploadFileAction(form())).resolves.toEqual({ fileName: "x.txt", fileId: 1 });
      expect(mocks.uploadFile).toHaveBeenCalledTimes(1);
    });
  });

  describe("DISABLE_VERCEL_INTEGRATION", () => {
    it("refuses a private-repo deploy and never calls the service", async () => {
      process.env.DISABLE_VERCEL_INTEGRATION = "true";

      await expect(
        deployPrivateRepository({ templateRepo: "owner/repo", userId: "user_1" })
      ).resolves.toEqual({ success: false, error: FEATURE_DISABLED_MESSAGE });
      expect(mocks.deployPrivateRepositoryService).not.toHaveBeenCalled();
    });
  });
});
