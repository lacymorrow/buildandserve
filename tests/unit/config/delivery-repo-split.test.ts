/**
 * Regression tests for LAC-5299.
 *
 * `siteConfig.repo` had two jobs and served only one of them. It names the
 * PUBLIC repo for marketing and SEO (`shipkit-io/bones`, set deliberately in
 * LAC-3164 to stop claiming the paid product was open source), and every
 * paid-delivery path read the same field: the collaborator grant, the access
 * check, the archive download, the clone instructions a buyer is shown. So
 * buyers were granted access to the free starter, or to nothing.
 *
 * `siteConfig.deliveryRepo` is now the private delivery repo. These tests fail
 * if the two fields are ever collapsed back into one, or if a reader is wired to
 * the wrong one.
 *
 * Service-side resolution is covered in
 * `tests/unit/server/services/github-delivery-repo.test.ts` and
 * `tests/unit/server/services/github-download-delivery-repo.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { siteConfig } from "@/config/site-config";

const PUBLIC_REPO = { owner: "shipkit-io", name: "bones" };
const DELIVERY_REPO = { owner: "lacymorrow", name: "shipkit" };

describe("siteConfig.repo is the public pair (LAC-5299)", () => {
  it("names the free, public starter", () => {
    expect(siteConfig.repo.owner).toBe(PUBLIC_REPO.owner);
    expect(siteConfig.repo.name).toBe(PUBLIC_REPO.name);
    expect(siteConfig.repo.url).toBe("https://github.com/shipkit-io/bones");
  });

  it("formats clone and ssh URLs from its own pair", () => {
    expect(siteConfig.repo.format.clone()).toBe("https://github.com/shipkit-io/bones.git");
    expect(siteConfig.repo.format.ssh()).toBe("git@github.com:shipkit-io/bones.git");
  });
});

describe("siteConfig.deliveryRepo is the private pair (LAC-5299)", () => {
  it("names the private repo buyers are granted access to", () => {
    expect(siteConfig.deliveryRepo.owner).toBe(DELIVERY_REPO.owner);
    expect(siteConfig.deliveryRepo.name).toBe(DELIVERY_REPO.name);
    expect(siteConfig.deliveryRepo.url).toBe("https://github.com/lacymorrow/shipkit");
  });

  it("formats clone and ssh URLs from its own pair, not from the public one", () => {
    expect(siteConfig.deliveryRepo.format.clone()).toBe(
      "https://github.com/lacymorrow/shipkit.git"
    );
    expect(siteConfig.deliveryRepo.format.ssh()).toBe("git@github.com:lacymorrow/shipkit.git");
  });
});

/**
 * The test that stops this collapsing back into one field. If someone points
 * one at the other, every other assertion here still has to be updated by hand,
 * but this one fails on the spot.
 */
describe("the two repos are never the same repo (LAC-5299)", () => {
  it("differs in owner, name and url", () => {
    expect(siteConfig.deliveryRepo.owner).not.toBe(siteConfig.repo.owner);
    expect(siteConfig.deliveryRepo.name).not.toBe(siteConfig.repo.name);
    expect(siteConfig.deliveryRepo.url).not.toBe(siteConfig.repo.url);
  });

  it("produces different clone and ssh URLs", () => {
    expect(siteConfig.deliveryRepo.format.clone()).not.toBe(siteConfig.repo.format.clone());
    expect(siteConfig.deliveryRepo.format.ssh()).not.toBe(siteConfig.repo.format.ssh());
  });
});

describe("public surfaces resolve to the public repo (LAC-5299)", () => {
  it("serves the public repo from /.well-known/repository", async () => {
    const { GET } = await import("@/app/wellknown/repository/route");
    const body = await GET().json();

    expect(body).toMatchObject({
      url: "https://github.com/shipkit-io/bones",
      owner: PUBLIC_REPO.owner,
      name: PUBLIC_REPO.name,
      clone: "https://github.com/shipkit-io/bones.git",
      ssh: "git@github.com:shipkit-io/bones.git",
    });
    // A private repo URL here is a dead link for every agent that reads it.
    expect(JSON.stringify(body)).not.toContain(`${DELIVERY_REPO.owner}/${DELIVERY_REPO.name}`);
  });

  it("credits the public repo in humans.txt", async () => {
    const { GET } = await import("@/app/humans.txt/route");
    const body = await GET().text();

    expect(body).toContain("Repository: https://github.com/shipkit-io/bones");
    expect(body).toContain("Clone: https://github.com/shipkit-io/bones.git");
    expect(body).toContain("SSH: git@github.com:shipkit-io/bones.git");
    // Not the bare owner: the creator's own name and site legitimately appear
    // in the TEAM block. The repo path is the thing that must not leak here.
    expect(body).not.toContain(`${DELIVERY_REPO.owner}/${DELIVERY_REPO.name}`);
  });

  it("points SEO metadata and the vcs-git link hint at the public repo", async () => {
    const { metadata, headLinkHints } = await import("@/config/metadata");

    expect(metadata.other?.repository).toBe("https://github.com/shipkit-io/bones");
    expect(metadata.other?.source).toBe("https://github.com/shipkit-io/bones");
    expect(headLinkHints).toEqual(
      expect.arrayContaining([{ rel: "vcs-git", href: "https://github.com/shipkit-io/bones" }])
    );
  });
});
