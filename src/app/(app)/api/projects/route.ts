import { type NextRequest, NextResponse } from "next/server";
import { auth } from "@/server/auth";
import { projectService } from "@/server/services/project-service";

/**
 * GET /api/projects?teamId=xxx
 *
 * Get all projects for a team.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Authentication required" }, { status: 401 });
    }

    const searchParams = request.nextUrl.searchParams;
    const teamId = searchParams.get("teamId");

    if (!teamId) {
      return NextResponse.json({ error: "teamId is required" }, { status: 400 });
    }

    // `teamId` is caller-supplied, so a session alone proves nothing about it.
    // This has to gate the read rather than filter its result.
    const isMember = await projectService.userHasAccessToTeam(session.user.id, teamId);
    if (!isMember) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const projects = await projectService.getTeamProjects(teamId);
    return NextResponse.json({ projects });
  } catch (error) {
    console.error("Failed to fetch projects:", error);
    return NextResponse.json({ error: "Failed to fetch projects" }, { status: 500 });
  }
}
