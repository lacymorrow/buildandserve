export const dynamic = "force-dynamic";

import { type NextRequest, NextResponse } from "next/server";
import { auth } from "@/server/auth";
import { ErrorService } from "@/server/services/error-service";
import { projectService } from "@/server/services/project-service";
import { teamService } from "@/server/services/team-service";

/**
 * GET /api/projects?teamId=xxx
 *
 * Get all projects for a team.
 *
 * @security The session says who is asking; it says nothing about whether they
 * belong to the team in the query string. Without the membership check this
 * route listed every project in any team to any signed-in caller, guest
 * sessions included, and each row carries its members' full user rows
 * (LAC-5489).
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

    // Any member may list a team's projects; a non-member may not. Throws
    // FORBIDDEN, which the catch below turns into a 403.
    await teamService.requireTeamMembership(teamId, session.user.id);

    const projects = await projectService.getTeamProjects(teamId);
    return NextResponse.json({ projects });
  } catch (error) {
    // A refusal is not a server fault. Reporting it as a 500 would also tell
    // the caller that something unusual happened for this team id, where a 403
    // is the same answer for a team that is missing and one they are not in.
    if (ErrorService.isAppError(error) && error.code === "FORBIDDEN") {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }

    console.error("Failed to fetch projects:", error);
    return NextResponse.json({ error: "Failed to fetch projects" }, { status: 500 });
  }
}
