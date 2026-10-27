/**
 * The HTTP surface of `@/server/actions/github`.
 *
 * Every export of a `"use server"` module is a public endpoint, so the set of
 * exports here *is* the attack surface, and three separate holes came from
 * actions in this file granting a private-repo collaborator invite:
 *
 * - LAC-5034: `connectGitHub` took the username, GitHub id and access token
 *   from its caller and wrote all three through unverified.
 * - LAC-5036: `updateGitHubUsername` and `verifyGitHubUsername` granted on any
 *   username an authenticated user typed, gated only by a format regex.
 * - LAC-5745: `connectGitHub`, by then argument-free and looking safe, still
 *   granted to `users.githubUsername` read back from the database, and
 *   `updateProfile` let any caller write that column for their own row.
 *
 * All four are deleted. What remains is `disconnectGitHub`, a teardown path
 * that grants nothing. Repo access is claimed through the OAuth sign-in
 * callback, which grants to the login on the provider profile, or by an admin
 * from `/admin/github`.
 *
 * This file is now that one assertion. It is deliberately a whole-module
 * check rather than a per-function one: the failure mode is someone adding a
 * convenient new action here, and a test that names only today's functions
 * would not notice.
 */

import { describe, expect, it } from "vitest";

describe("@/server/actions/github HTTP surface", () => {
  it("exports nothing that can grant repository access", async () => {
    const actions = await import("@/server/actions/github");

    expect(Object.keys(actions).sort()).toEqual(["disconnectGitHub"]);
  });
});
