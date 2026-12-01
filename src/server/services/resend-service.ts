import { RESEND_FROM_EMAIL } from "@/config/constants";
import { siteConfig } from "@/config/site-config";
import { resend } from "@/lib/resend";
import { assertFeatureEnabled } from "@/server/feature-guard";

export const sendFeedbackEmail = async (content: string): Promise<void> => {
  // The guard lives here and not only on the calling action because two actions
  // reach this mailer: `sendFeedback` in resend-actions, which is guarded, and
  // `submitFeedback` via feedback-service, which was not. A guard on one action
  // does not cover a second caller of the same service.
  assertFeatureEnabled("RESEND");

  try {
    if (!resend) {
      console.warn("Resend client not initialized - RESEND_API_KEY not set");
      return;
    }

    const _result = await resend.emails.send({
      from: `🍱 ${siteConfig.title} <${RESEND_FROM_EMAIL}>`,
      to: [siteConfig.creator.email],
      subject: "New Feedback Received",
      html: `<p>${content}</p>`,
    });
  } catch (error) {
    console.error("Error sending feedback:", error);
    throw new Error("Failed to send feedback email");
  }
};
