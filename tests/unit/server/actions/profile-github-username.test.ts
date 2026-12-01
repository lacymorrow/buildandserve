/**
 * Regression test for LAC-5745, the security finding on PR #491 (LAC-5036).
 *
 * `updateProfile` is a `"use server"` export, so it is a public HTTP endpoint
 * that receives whatever JSON the caller sends. It used to write
 * `githubUsername` straight onto the caller's own row with no zod, no format
 * check and no proof the caller controlled that GitHub account
 * (`updateProfileSchema` existed but was imported nowhere).
 *
 * That column was then the grantee for a repo collaborator invite:
 * `connectGitHub()` read it and handed it to `grantGitHubAccess`. The
 * `authority` added in LAC-5036 names who is *entitled*, not who receives the
 * grant, so one paying user could set the column to any login, call
 * `connectGitHub()`, and put that account on the private delivery repo. Repeat
 * without limit: one purchase, unlimited seats. The invite outlives the column,
 * so reverting the row does not undo it.
 *
 * The column is now written only by the OAuth sign-in callback, from the
 * provider profile. This test pins the endpoint shut. TypeScript already
 * rejects the property, which is why the call below casts: the point is the
 * runtime behaviour an HTTP caller sees, not the type.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  set: vi.fn(),
}));

vi.mock("@/server/auth", () => ({ auth: mocks.auth }));

vi.mock("@/server/db", () => {
  const where = vi.fn().mockResolvedValue(undefined);
  const set = (values: unknown) => {
    mocks.set(values);
    return { where };
  };
  return { db: { update: () => ({ set }) } };
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

describe("updateProfile and users.githubUsername (LAC-5745)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    mocks.auth.mockResolvedValue({ user: { id: "attacker-1" } });
  });

  it("never writes githubUsername, whatever the caller sends", async () => {
    const { updateProfile } = await import("@/server/actions/settings");

    const result = await (updateProfile as (data: unknown) => Promise<{ success: boolean }>)({
      name: "me",
      bio: "mine",
      githubUsername: "someone-elses-account",
    });

    expect(result.success).toBe(true);
    expect(mocks.set).toHaveBeenCalledTimes(1);

    const written = mocks.set.mock.calls[0]?.[0] as Record<string, unknown>;
    // Not "is it null", but "is the column absent from the update at all".
    // A null would still be a write, and would clear a real linked username.
    expect(Object.keys(written)).not.toContain("githubUsername");
    // The fields the profile form actually sends still get through.
    expect(written).toMatchObject({ name: "me", bio: "mine" });
  });

  it("still refuses an unauthenticated caller", async () => {
    mocks.auth.mockResolvedValue(null);
    const { updateProfile } = await import("@/server/actions/settings");

    await expect(updateProfile({ name: "me" })).resolves.toEqual({
      success: false,
      error: "Not authenticated",
    });
    expect(mocks.set).not.toHaveBeenCalled();
  });
});
