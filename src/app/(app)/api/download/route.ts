import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { type NextRequest, NextResponse } from "next/server";
import { routes } from "@/config/routes";
import { siteConfig } from "@/config/site-config";
import { logger } from "@/lib/logger";
import { auth } from "@/server/auth";
import { isAdmin } from "@/server/services/admin-service";
import { getLatestReleaseFile } from "@/server/services/github/github-download-service";
import { hasPurchasedShipkit, orderGrantsShipkit } from "@/server/services/shipkit-entitlement";

/**
 * Route handler for file downloads.
 * Streams the file directly to the client using Node.js streams.
 *
 * @param request - The incoming request
 * @returns NextResponse with the file stream or a redirect
 */
export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const email = searchParams.get("email");
  const orderId = searchParams.get("orderId");
  const session = await auth();

  if (!email && !orderId && !session?.user?.id) {
    logger.warn("Invalid download request");
    return NextResponse.redirect(new URL(routes.auth.signIn, siteConfig.url));
  }

  if (email && orderId) {
    // The link from a Lemon Squeezy receipt. Answered from our payment rows,
    // not the Lemon Squeezy API, which shuts down on 31 March 2027. The row
    // guard keeps test-mode orders out, since email + order id is the whole
    // proof here (LAC-4890).
    if (!(await orderGrantsShipkit(email, orderId))) {
      logger.warn("No paid ShipKit order for download link", { orderId });
      return NextResponse.redirect(new URL(routes.auth.signIn, siteConfig.url));
    }
  } else if (!session?.user?.id) {
    logger.warn("Unauthorized download attempt");
    return NextResponse.redirect(new URL(routes.auth.signIn, siteConfig.url));
  } else {
    // User is logged in - verify they have purchased the specific variant or are admin
    const userId = session.user.id;
    const userEmail = session.user.email || "";

    const [isUserAdmin, hasPurchased] = await Promise.all([
      isAdmin({ email: userEmail, userId }),
      hasPurchasedShipkit(userId),
    ]);

    if (!isUserAdmin && !hasPurchased) {
      logger.warn("User has not purchased product", { userId, email: userEmail });
      return NextResponse.redirect(new URL(routes.app.dashboard, siteConfig.url));
    }
  }

  try {
    const filePath = await getLatestReleaseFile();
    const stats = await stat(filePath);

    // Create a ReadableStream from the file stream
    const stream = createReadStream(filePath);
    const readableStream = new ReadableStream({
      start(controller) {
        stream.on("data", (chunk: string | Buffer) => {
          controller.enqueue(chunk);
        });
        stream.on("end", () => controller.close());
        stream.on("error", (error) => controller.error(error));
      },
      cancel() {
        stream.destroy();
      },
    });

    // Return the file as a response
    return new NextResponse(readableStream, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Length": stats.size.toString(),
        "Content-Disposition": `attachment; filename="${siteConfig.title.toLowerCase()}.zip"`,
        "Cache-Control": "public, max-age=3600",
      },
    });
  } catch (error) {
    logger.error("Error serving download", {
      error,
      userId: session?.user?.id,
    });

    return NextResponse.redirect(new URL(`${routes.docs}?error=download-failed`, siteConfig.url));
  }
}
