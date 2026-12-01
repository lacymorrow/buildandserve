import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-5238. `withActor` is the structural half of the fix: the action's
 * client-facing signature has no slot for an actor id, so no action can read
 * one off the wire again.
 */

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/logger", () => ({ logger: mocks.logger }));
vi.mock("@/server/auth", () => ({ auth: mocks.auth }));

import { requireActor, UNAUTHENTICATED_MESSAGE, withActor } from "@/server/auth-guard";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("requireActor", () => {
  it("returns the session user", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user_1", email: "a@b.test" } });

    await expect(requireActor()).resolves.toEqual({ userId: "user_1", email: "a@b.test" });
  });

  it("refuses when there is no session", async () => {
    mocks.auth.mockResolvedValue(null);

    await expect(requireActor()).rejects.toThrow(UNAUTHENTICATED_MESSAGE);
  });

  it("refuses a session whose user has no id", async () => {
    mocks.auth.mockResolvedValue({ user: { email: "a@b.test" } });

    await expect(requireActor()).rejects.toThrow(UNAUTHENTICATED_MESSAGE);
  });

  it("refuses with an UNAUTHORIZED code the action error handler keeps", async () => {
    mocks.auth.mockResolvedValue(null);

    await expect(requireActor()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("asks auth() for the session without protect, so it refuses instead of redirecting", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user_1", email: null } });

    await requireActor();

    // `auth({ protect: true })` answers by redirecting, which is right for a
    // page and wrong for an action: the caller gets a redirect it never
    // follows instead of an error its handler understands.
    expect(mocks.auth).toHaveBeenCalledWith();
  });
});

describe("withActor", () => {
  it("hands the handler the session actor ahead of the caller's arguments", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user_1", email: "a@b.test" } });
    const handler = vi.fn(async () => "done");
    const action = withActor(handler);

    await expect(action("team_1", "member")).resolves.toBe("done");
    expect(handler).toHaveBeenCalledWith(
      { userId: "user_1", email: "a@b.test" },
      "team_1",
      "member"
    );
  });

  it("never runs the handler without a session", async () => {
    mocks.auth.mockResolvedValue(null);
    const handler = vi.fn(async () => "done");
    const action = withActor(handler);

    await expect(action("team_1")).rejects.toThrow(UNAUTHENTICATED_MESSAGE);
    expect(handler).not.toHaveBeenCalled();
  });
});
