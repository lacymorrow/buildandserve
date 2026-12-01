import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression cover for LAC-5169.
 *
 * `forgotPasswordAction` and `resetPasswordAction` are zsa server actions, so
 * awaiting one resolves to a `[data, error]` tuple. On failure the handler
 * returns `{ ok: false, error }` and zsa reports no error of its own, so the
 * shape that reaches the form is `[{ ok: false, error: "..." }, null]`.
 *
 * Both forms used to branch on `error` (null here) and on `data.ok` (false
 * here) and had no third branch, so the one shape the server actually returns
 * on failure matched neither. Measured on prod: zero toasts, no inline
 * message, no console error, and the submit button simply re-enabled. The
 * server computes a useful message and the UI dropped it.
 *
 * The invariant: no submit ends in silence, and when the server supplies a
 * message the user sees that message.
 */

const toastError = vi.fn();
const toastSuccess = vi.fn();
const forgotPasswordAction = vi.fn();
const resetPasswordAction = vi.fn();
const routerPush = vi.fn();

vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => toastError(...args),
    success: (...args: unknown[]) => toastSuccess(...args),
  },
}));

vi.mock("@/server/actions/auth", () => ({
  forgotPasswordAction: (...args: unknown[]) => forgotPasswordAction(...args),
  resetPasswordAction: (...args: unknown[]) => resetPasswordAction(...args),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush }),
}));

const FORGOT_MESSAGE = "An error occurred while authenticating, please try again.";
const RESET_MESSAGE =
  "This password reset link is invalid or has expired. Please request a new one.";

const descriptionOf = (call: unknown[] | undefined) =>
  (call?.[1] as { description?: string } | undefined)?.description;

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.resetModules();
});

describe("forgot-password form", () => {
  const submit = async () => {
    const { ForgotPasswordForm } =
      await import("@/app/(app)/(authentication)/forgot-password/_components/forgot-password-form");
    render(<ForgotPasswordForm />);

    fireEvent.change(screen.getByLabelText(/email/i), {
      target: { value: "someone@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /submit/i }));
  };

  it("shows the server's message for the zsa tuple [{ok:false,error}, null]", async () => {
    forgotPasswordAction.mockResolvedValue([{ ok: false, error: FORGOT_MESSAGE }, null]);

    await submit();

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(descriptionOf(toastError.mock.calls[0])).toBe(FORGOT_MESSAGE);
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("falls back to a usable message when ok:false carries no error string", async () => {
    forgotPasswordAction.mockResolvedValue([{ ok: false }, null]);

    await submit();

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(descriptionOf(toastError.mock.calls[0])).toBeTruthy();
  });

  it("reports the zsa-level error when one is present", async () => {
    forgotPasswordAction.mockResolvedValue([null, { message: "NOT_AUTHORIZED" }]);

    await submit();

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(descriptionOf(toastError.mock.calls[0])).toBe("NOT_AUTHORIZED");
  });

  it("still reports success on the ok:true tuple", async () => {
    forgotPasswordAction.mockResolvedValue([{ ok: true }, null]);

    await submit();

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe("reset-password form", () => {
  const submit = async () => {
    const { ResetPasswordForm } =
      await import("@/app/(app)/(authentication)/reset-password/_components/reset-password-form");
    render(<ResetPasswordForm token="bogus-token" />);

    fireEvent.change(screen.getByLabelText(/new password/i), {
      target: { value: "Sup3rSecret!" },
    });
    fireEvent.change(screen.getByLabelText(/confirm password/i), {
      target: { value: "Sup3rSecret!" },
    });
    fireEvent.click(screen.getByRole("button", { name: /reset password/i }));
  };

  it("shows the server's message for the zsa tuple [{ok:false,error}, null]", async () => {
    resetPasswordAction.mockResolvedValue([{ ok: false, error: RESET_MESSAGE }, null]);

    await submit();

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(descriptionOf(toastError.mock.calls[0])).toBe(RESET_MESSAGE);
    expect(routerPush).not.toHaveBeenCalled();
  });

  it("falls back to a usable message when ok:false carries no error string", async () => {
    resetPasswordAction.mockResolvedValue([{ ok: false }, null]);

    await submit();

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(descriptionOf(toastError.mock.calls[0])).toBeTruthy();
  });

  it("still redirects on the ok:true tuple", async () => {
    resetPasswordAction.mockResolvedValue([{ ok: true }, null]);

    await submit();

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
    expect(routerPush).toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });
});
