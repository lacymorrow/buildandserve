/**
 * Regression cover for LAC-5194.
 *
 * The download page is the buyer's proof that they got what they paid for. It
 * used to decide that from `getGitHubConnectionStatus().isConnected`, which is
 * true the moment someone signs in with GitHub and says nothing at all about
 * whether the collaborator grant landed. Production's GITHUB_ACCESS_TOKEN was a
 * revoked PAT answering 401 to everything, the grant failure was swallowed in
 * the sign-in callback, and the page still showed "Connected" plus a
 * `git clone` command that could not work.
 *
 * The invariant: clone instructions appear only when the server has confirmed
 * real repository access. Anything less says so.
 */

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RepoAccessStatus } from "@/server/services/github/github-service";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  getUserPaymentStatus: vi.fn(),
  getGitHubConnectionStatus: vi.fn(),
  getRepoAccessStatus: vi.fn(),
}));

vi.mock("@/server/auth", () => ({ auth: mocks.auth }));

vi.mock("@/server/services/payment-service", () => ({
  PaymentService: { getUserPaymentStatus: mocks.getUserPaymentStatus },
}));

vi.mock("@/server/services/github/github-token-service", () => ({
  getGitHubConnectionStatus: mocks.getGitHubConnectionStatus,
}));

vi.mock("@/server/services/github/github-service", () => ({
  getRepoAccessStatus: mocks.getRepoAccessStatus,
}));

vi.mock("@/components/buttons/github-oauth-button", () => ({
  GitHubOAuthButton: () => <button type="button">Connect GitHub</button>,
}));

// The granted-state claim, asserted on its prose rather than on the `git clone`
// string: CodeWindow highlights the command and splits it across spans.
const CLONE_PROMISE = /now clone the repository directly/i;
const SUPPORT_FALLBACK = /could not confirm repository access/i;

/** A signed-in buyer whose GitHub account is linked. */
const renderForBuyer = async (repoAccess: RepoAccessStatus) => {
  mocks.auth.mockResolvedValue({ user: { id: "user-1", email: "buyer@example.com" } });
  mocks.getUserPaymentStatus.mockResolvedValue(true);
  mocks.getGitHubConnectionStatus.mockResolvedValue({
    isConnected: true,
    username: "buyer",
    accessToken: "gho_user_token",
  });
  mocks.getRepoAccessStatus.mockResolvedValue(repoAccess);

  const { default: DownloadPage } = await import("@/app/(app)/(dashboard)/download/page");
  render(<TooltipProvider>{await DownloadPage()}</TooltipProvider>);
};

describe("download page repository access (LAC-5194)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows clone instructions only once real access is confirmed", async () => {
    await renderForBuyer("granted");

    expect(screen.getByText(CLONE_PROMISE)).toBeTruthy();
    expect(screen.queryByText(SUPPORT_FALLBACK)).toBeNull();
  });

  it("does not promise a clone the buyer cannot do when our credential is dead", async () => {
    await renderForBuyer("unavailable");

    // The bug: an OAuth link alone put the clone command on screen.
    expect(screen.queryByText(CLONE_PROMISE)).toBeNull();
    expect(screen.getByText(SUPPORT_FALLBACK)).toBeTruthy();
  });

  it("tells an invited buyer to accept the invite instead of claiming access", async () => {
    await renderForBuyer("pending");

    expect(screen.queryByText(CLONE_PROMISE)).toBeNull();
    expect(screen.getByText(/accept the invite/i)).toBeTruthy();
  });

  it("asks a buyer with no access and no invite to contact support", async () => {
    await renderForBuyer("none");

    expect(screen.queryByText(CLONE_PROMISE)).toBeNull();
    expect(screen.getByText(SUPPORT_FALLBACK)).toBeTruthy();
  });

  it("never asks GitHub about a visitor who has not purchased", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user-2", email: "browser@example.com" } });
    mocks.getUserPaymentStatus.mockResolvedValue(false);
    mocks.getGitHubConnectionStatus.mockResolvedValue({
      isConnected: true,
      username: "browser",
      accessToken: "gho_user_token",
    });

    const { default: DownloadPage } = await import("@/app/(app)/(dashboard)/download/page");
    render(<TooltipProvider>{await DownloadPage()}</TooltipProvider>);

    expect(mocks.getRepoAccessStatus).not.toHaveBeenCalled();
    expect(screen.queryByText(CLONE_PROMISE)).toBeNull();
  });
});
