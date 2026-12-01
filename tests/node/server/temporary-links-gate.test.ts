import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-8139. The temporary-links service takes `userId` as an argument, so it
 * must never be a `"use server"` module (every export would be a candidate
 * public endpoint). The only public entry is `generateTemporaryLink`, which
 * takes the owner from the session. These tests pin both halves.
 */

const { authMock, createMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  createMock: vi.fn(),
}));

vi.mock("@/server/auth", () => ({ auth: authMock }));
vi.mock("@/server/services/temporary-links", () => ({
  createTemporaryLink: createMock,
}));

import { generateTemporaryLink } from "@/server/actions/temporary-links";

const ROOT = join(__dirname, "..", "..", "..");

describe("generateTemporaryLink auth gate", () => {
  beforeEach(() => {
    authMock.mockReset();
    createMock.mockReset();
  });

  it("throws and writes no row without a session", async () => {
    authMock.mockResolvedValue(null);
    await expect(generateTemporaryLink({ data: "x" })).rejects.toThrow("Authentication required");
    expect(createMock).not.toHaveBeenCalled();
  });

  it("throws and writes no row when the session has no user id", async () => {
    authMock.mockResolvedValue({ user: {} });
    await expect(generateTemporaryLink()).rejects.toThrow("Authentication required");
    expect(createMock).not.toHaveBeenCalled();
  });

  it("owns the link by the session id, ignoring any caller-supplied userId", async () => {
    authMock.mockResolvedValue({ user: { id: "session-user" } });
    createMock.mockResolvedValue([{ id: "link-1" }]);
    await generateTemporaryLink({ data: "x", userId: "victim" } as never);
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ userId: "session-user" }));
  });
});

describe("temporary-links service is not a server action module", () => {
  const source = readFileSync(join(ROOT, "src/server/services/temporary-links.ts"), "utf8");

  it('has no "use server" directive', () => {
    expect(source).not.toMatch(/^\s*["']use server["']/m);
  });

  it('imports "server-only"', () => {
    expect(source).toMatch(/^import ["']server-only["'];/m);
  });
});
