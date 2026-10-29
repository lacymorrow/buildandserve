import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-5489 finding 3. `GET /api/projects?teamId=<any>` checked the session and
 * then handed the caller's own `teamId` straight to
 * `projectService.getTeamProjects`, which filters on `projects.teamId` and
 * nothing else. Any signed-in caller, guest sessions included, could list every
 * project in any team, and the query selects each member's whole `user` row.
 *
 * The check that closes it is one call, so the test that keeps it closed asks
 * for the thing that matters: with no membership, the route refuses and
 * `getTeamProjects` is never reached.
 *
 * `next/server` is aliased to `tests/shims/next-server.ts` in `vitest.config.ts`,
 * so there is no real `Response` here: `NextResponse.json(body, init)` returns
 * `{ body, init }`, and a `NextRequest` is an empty class. Hence the two
 * readers below and a hand-built request, rather than a `Request` and
 * `response.status`.
 */

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  requireTeamMembership: vi.fn(),
  getTeamProjects: vi.fn(),
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/lib/logger", () => ({ logger: mocks.logger }));
vi.mock("@/server/auth", () => ({ auth: mocks.auth }));
vi.mock("@/server/services/team-service", () => ({
  TEAM_MANAGE_ROLES: ["owner", "admin"],
  teamService: { requireTeamMembership: mocks.requireTeamMembership },
}));
vi.mock("@/server/services/project-service", () => ({
  PROJECT_MANAGE_ROLES: ["owner", "admin"],
  projectService: { getTeamProjects: mocks.getTeamProjects },
}));

import type { NextRequest } from "next/server";
import { GET } from "@/app/(app)/api/projects/route";

const SESSION = { user: { id: "member_1", email: "member@example.test" } };

const request = (query: string) =>
  ({ nextUrl: new URL(`https://example.test/api/projects${query}`) }) as unknown as NextRequest;

/** `NextResponse.json` with no init is a 200. */
const statusOf = (response: unknown) =>
  (response as { init?: { status?: number } }).init?.status ?? 200;
const bodyOf = (response: unknown) => (response as { body: unknown }).body;

const forbidden = () =>
  Object.assign(new Error("You do not have access to that team"), { code: "FORBIDDEN" });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.auth.mockResolvedValue(SESSION);
  mocks.requireTeamMembership.mockResolvedValue("member");
  mocks.getTeamProjects.mockResolvedValue([{ id: "project_1", name: "Mine" }]);
});

describe("GET /api/projects", () => {
  it("answers 401 with no session and reads nothing", async () => {
    mocks.auth.mockResolvedValue(null);

    const response = await GET(request("?teamId=team_victim"));

    expect(statusOf(response)).toBe(401);
    expect(mocks.requireTeamMembership).not.toHaveBeenCalled();
    expect(mocks.getTeamProjects).not.toHaveBeenCalled();
  });

  it("answers 400 with no teamId", async () => {
    const response = await GET(request(""));

    expect(statusOf(response)).toBe(400);
    expect(mocks.getTeamProjects).not.toHaveBeenCalled();
  });

  it("answers 403 for a team the caller does not belong to, and does not fetch", async () => {
    mocks.requireTeamMembership.mockRejectedValue(forbidden());

    const response = await GET(request("?teamId=team_victim"));

    expect(statusOf(response)).toBe(403);
    expect(mocks.getTeamProjects).not.toHaveBeenCalled();
  });

  it("checks membership with the session user id, not one from the query string", async () => {
    await GET(request("?teamId=team_1&userId=someone_else"));

    expect(mocks.requireTeamMembership).toHaveBeenCalledWith("team_1", "member_1");
  });

  it("lists the projects for a team the caller belongs to", async () => {
    const response = await GET(request("?teamId=team_1"));

    expect(statusOf(response)).toBe(200);
    expect(bodyOf(response)).toEqual({ projects: [{ id: "project_1", name: "Mine" }] });
    expect(mocks.getTeamProjects).toHaveBeenCalledWith("team_1");
  });

  it("still answers 500 for a fault that is not a refusal", async () => {
    mocks.getTeamProjects.mockRejectedValue(new Error("connection reset"));

    const response = await GET(request("?teamId=team_1"));

    expect(statusOf(response)).toBe(500);
  });
});
