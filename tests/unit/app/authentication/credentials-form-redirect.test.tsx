import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression cover for the second half of LAC-5021, found by QA on LAC-5023.
 *
 * Once the session-strategy fix let credentials sign-in actually create a
 * session, the form still never reached the dashboard. It showed "Signed in
 * successfully" and "Failed to sign in / Failed to construct 'URL': Invalid
 * URL" at the same time and stayed on `/sign-in`.
 *
 * Two defects, one symptom:
 *
 * 1. `AuthService.signInWithCredentials` read `.url` off the return value of
 *    Auth.js `signIn(..., { redirect: false })`, which is a plain **string**,
 *    not an `{ ok, url }` object. So `url` was always the `redirectTo`
 *    fallback, `routes.home`, which is `"/"`.
 * 2. The form then ran `new URL("/")` with no base, which throws, and the
 *    throw landed in the catch that renders the error toast.
 *
 * The endpoint-level verification on the PR passed because it never went
 * through this component. These tests drive the form.
 */

const pushMock = vi.fn();
const refreshMock = vi.fn();
const reloadMock = vi.fn();
const updateSessionMock = vi.fn();
const signInActionMock = vi.fn();
const toastSuccessMock = vi.fn();
const toastErrorMock = vi.fn();

vi.mock("next/navigation", () => ({
  usePathname: () => "/sign-in",
  useRouter: () => ({ push: pushMock, refresh: refreshMock }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/auth/use-session", () => ({
  useSession: () => ({ update: updateSessionMock }),
}));

vi.mock("@/server/actions/auth", () => ({
  signInWithCredentialsAction: signInActionMock,
}));

vi.mock("sonner", () => ({
  toast: { success: toastSuccessMock, error: toastErrorMock },
}));

const submit = async () => {
  const { CredentialsForm } =
    await import("@/app/(app)/(authentication)/_components/credentials-form");
  const { container } = render(<CredentialsForm />);

  fireEvent.change(screen.getByLabelText(/email/i), {
    target: { value: "test@shipkit.io" },
  });
  fireEvent.change(screen.getByLabelText(/password/i), {
    target: { value: "shipkit" },
  });

  const formEl = container.querySelector("form");
  if (!formEl) throw new Error("form did not render");
  // Submitting the form rather than clicking the button: the button is
  // disabled until react-hook-form marks the values valid, which is a race
  // the assertions below do not care about.
  fireEvent.submit(formEl);

  await waitFor(() => expect(signInActionMock).toHaveBeenCalledTimes(1));
};

describe("CredentialsForm redirect handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { origin: "http://localhost:3000", reload: reloadMock },
    });
  });

  afterEach(() => {
    vi.resetModules();
  });

  it("navigates on a root-relative url instead of throwing", async () => {
    // What the server action returns today: routes.home, a bare "/".
    // `new URL("/")` with no base throws, which is the reported bug.
    signInActionMock.mockResolvedValue({ ok: true, url: "/" });

    await submit();

    await waitFor(() => expect(toastSuccessMock).toHaveBeenCalledWith("Signed in successfully"));
    expect(toastErrorMock).not.toHaveBeenCalled();
    // pathname is "/sign-in" and the destination is "/", so this is a push.
    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(new URL(pushMock.mock.calls[0][0] as string).pathname).toBe("/");
  });

  it("navigates to a relative dashboard path", async () => {
    signInActionMock.mockResolvedValue({ ok: true, url: "/dashboard" });

    await submit();

    await waitFor(() => expect(pushMock).toHaveBeenCalledTimes(1));
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(new URL(pushMock.mock.calls[0][0] as string).pathname).toBe("/dashboard");
  });

  it("still accepts the absolute url Auth.js actually returns", async () => {
    signInActionMock.mockResolvedValue({ ok: true, url: "http://localhost:3000/dashboard" });

    await submit();

    await waitFor(() => expect(pushMock).toHaveBeenCalledTimes(1));
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(pushMock).toHaveBeenCalledWith("http://localhost:3000/dashboard");
  });

  it("reloads rather than pushing when already on the destination", async () => {
    signInActionMock.mockResolvedValue({ ok: true, url: "/sign-in" });

    await submit();

    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("falls back to the default destination when the action returns nothing", async () => {
    // The handler guards `result?.error` just above, so a nullish result is a
    // shape this component already contemplates. Reading `"url" in result`
    // unguarded would throw here and land in the same catch that produced the
    // original double-toast, so the fallback has to survive it.
    signInActionMock.mockResolvedValue(undefined);

    await submit();

    await waitFor(() => expect(pushMock).toHaveBeenCalledTimes(1));
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(new URL(pushMock.mock.calls[0][0] as string).pathname).toBe("/");
  });

  it("never reports success and failure together", async () => {
    signInActionMock.mockResolvedValue({ ok: false, error: "Invalid email or password." });

    await submit();

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled());
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
  });
});
