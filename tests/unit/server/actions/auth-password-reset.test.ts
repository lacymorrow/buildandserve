import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Guards the client-facing half of LAC-4776: `forgotPasswordAction` and
 * `resetPasswordAction` used to return `error.message` verbatim, and both
 * strings are rendered straight into a toast on an unauthenticated page. The
 * service-level anti-enumeration work is covered in
 * `tests/unit/server/services/auth-service.test.ts`; this file only asserts
 * that no internal error text survives the action boundary.
 */
const mocks = vi.hoisted(() => ({
  forgotPassword: vi.fn(),
  resetPassword: vi.fn(),
  isBetterAuthActive: vi.fn(() => false),
  betterAuthForgotPassword: vi.fn(),
  betterAuthResetPassword: vi.fn(),
}));

vi.mock("@/server/services/auth-service", () => ({
  AuthService: {
    forgotPassword: mocks.forgotPassword,
    resetPassword: mocks.resetPassword,
  },
}));

vi.mock("@/lib/auth/auth-strategy", () => ({
  isBetterAuthActive: mocks.isBetterAuthActive,
}));

vi.mock("@/server/better-auth/facade", () => ({
  betterAuthCredentials: {
    forgotPassword: mocks.betterAuthForgotPassword,
    resetPassword: mocks.betterAuthResetPassword,
  },
}));

vi.mock("@/lib/resend", () => ({ resend: null }));

import { STATUS_CODES } from "@/config/status-codes";
import { forgotPasswordAction, resetPasswordAction } from "@/server/actions/auth";

const SECRET = "Failed query: select id, email from db_user";

/**
 * Both actions now refuse up front when password login is off (LAC-5095).
 * AUTH_CREDENTIALS requires Payload, which requires a database, so a bare test
 * environment reads as disabled and every case below would refuse before
 * reaching the error-shape assertion that is actually under test.
 */
const enablePasswordLogin = () => {
  process.env.DATABASE_URL = "postgres://localhost:5432/test";
  process.env.PAYLOAD_SECRET = "payload-secret";
  process.env.BETTER_AUTH_SECRET = "better-auth-secret";
  delete process.env.DISABLE_AUTH_CREDENTIALS;
  delete process.env.DISABLE_BETTER_AUTH;
  delete process.env.DISABLE_PAYLOAD;
};

describe("forgotPasswordAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enablePasswordLogin();
    mocks.isBetterAuthActive.mockReturnValue(false);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("returns ok:true on success", async () => {
    mocks.forgotPassword.mockResolvedValue({ ok: true });

    const [data] = await forgotPasswordAction({ email: "user@example.com" });

    expect(data).toEqual({ ok: true });
  });

  it("returns the fixed auth-error string, not the internal message", async () => {
    mocks.forgotPassword.mockRejectedValue(new Error(SECRET));

    const [data] = await forgotPasswordAction({ email: "user@example.com" });

    expect(data).toEqual({ ok: false, error: STATUS_CODES.AUTH_ERROR.message });
    expect(JSON.stringify(data)).not.toContain("db_user");
  });

  it("does not leak the internal message from the Better Auth path either", async () => {
    mocks.isBetterAuthActive.mockReturnValue(true);
    mocks.betterAuthForgotPassword.mockRejectedValue(new Error(SECRET));

    const [data] = await forgotPasswordAction({ email: "user@example.com" });

    expect(data).toEqual({ ok: false, error: STATUS_CODES.AUTH_ERROR.message });
  });
});

describe("resetPasswordAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    enablePasswordLogin();
    mocks.isBetterAuthActive.mockReturnValue(false);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("returns ok:true on success", async () => {
    mocks.resetPassword.mockResolvedValue({ ok: true });

    const [data] = await resetPasswordAction({
      token: "tok",
      password: "password123",
      passwordConfirm: "password123",
    });

    expect(data).toEqual({ ok: true });
  });

  it("reports an expired token and an infrastructure fault with the same string", async () => {
    mocks.resetPassword.mockRejectedValue(new Error("Token is either invalid or has expired."));
    const [expired] = await resetPasswordAction({
      token: "tok",
      password: "password123",
      passwordConfirm: "password123",
    });

    mocks.resetPassword.mockRejectedValue(new Error(SECRET));
    const [faulted] = await resetPasswordAction({
      token: "tok",
      password: "password123",
      passwordConfirm: "password123",
    });

    expect(expired).toEqual({ ok: false, error: STATUS_CODES.PASSWORD_RESET_ERROR.message });
    expect(faulted).toEqual(expired);
    expect(JSON.stringify(faulted)).not.toContain("db_user");
  });
});
