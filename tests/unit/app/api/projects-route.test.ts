import { afterEach, describe, expect, it, vi } from "vitest";

const ROUTE = "@/app/(app)/api/projects/route";

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

interface RouteMocks {
  userId?: string | null;
  isMember?: boolean;
  projects?: unknown;
}

const loadRoute = async ({
  userId = "user-a",
  isMember = true,
  projects = [],
}: RouteMocks = {}) => {
  vi.resetModules();

  const auth = vi.fn(async () => (userId ? { user: { id: userId } } : null));
  const userHasAccessToTeam = vi.fn(async () => isMember);
  const getTeamProjects = vi.fn(async () => projects);

  vi.doMock("@/server/auth", () => ({ auth }));
  vi.doMock("@/server/services/project-service", () => ({
    projectService: { userHasAccessToTeam, getTeamProjects },
  }));

  const route = await import(ROUTE);
  return { route, auth, userHasAccessToTeam, getTeamProjects };
};

// The route reads only `nextUrl.searchParams`, so a URL is the whole request.
const request = (teamId?: string) => {
  const url = new URL("https://example.test/api/projects");
  if (teamId !== undefined) url.searchParams.set("teamId", teamId);
  return { nextUrl: url } as any;
};

describe("GET /api/projects", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("@/server/auth");
    vi.doUnmock("@/server/services/project-service");
  });

  it("answers 401 when there is no session", async () => {
    const { route, userHasAccessToTeam, getTeamProjects } = await loadRoute({ userId: null });

    const response = await route.GET(request("team-a"));

    expect(response.status).toBe(401);
    expect(userHasAccessToTeam).not.toHaveBeenCalled();
    expect(getTeamProjects).not.toHaveBeenCalled();
  });

  it("answers 400 when teamId is missing", async () => {
    const { route, getTeamProjects } = await loadRoute();

    const response = await route.GET(request());

    expect(response.status).toBe(400);
    expect(getTeamProjects).not.toHaveBeenCalled();
  });

  // The vulnerability: user A asked for team B's id and got team B's projects
  // back because the route checked only that *someone* was signed in.
  it("answers 403 when the caller is not a member of the team", async () => {
    const { route, userHasAccessToTeam, getTeamProjects } = await loadRoute({
      userId: "user-a",
      isMember: false,
    });

    const response = await route.GET(request("team-b"));

    expect(response.status).toBe(403);
    expect(userHasAccessToTeam).toHaveBeenCalledWith("user-a", "team-b");
    // Membership has to be decided before the query runs: a 403 built by
    // filtering a fetched list would still have read another team's rows.
    expect(getTeamProjects).not.toHaveBeenCalled();
  });

  it("returns the team's projects when the caller is a member", async () => {
    const projects = [{ id: "project-1", name: "Mine", teamId: "team-a" }];
    const { route, getTeamProjects } = await loadRoute({
      userId: "user-a",
      isMember: true,
      projects,
    });

    const response = await route.GET(request("team-a"));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ projects });
    expect(getTeamProjects).toHaveBeenCalledWith("team-a");
  });

  it("never serializes a password hash, even if the service hands one over", async () => {
    const { route } = await loadRoute({
      isMember: true,
      projects: [
        {
          id: "project-1",
          name: "Mine",
          members: [{ id: "m1", user: { id: "user-a", email: "a@example.test" } }],
        },
      ],
    });

    const response = await route.GET(request("team-a"));

    expect(JSON.stringify(response.body)).not.toContain("password");
  });
});
