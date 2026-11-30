"use server";

import { siteConfig } from "@/config/site-config";
import { env } from "@/env";
import { resend } from "@/lib/resend";
import { isFeatureEnabled } from "@/server/feature-guard";
import { addWaitlistEntry, isEmailOnWaitlist } from "@/server/services/waitlist-service";

export interface WaitlistFormData {
  email: string;
  name: string;
  company?: string;
  role?: string;
  projectType?: string;
  timeline?: string;
  interests?: string;
}

/**
 * Adds a user to the waitlist with additional metadata.
 * @param formData - The waitlist form data
 * @returns A promise that resolves with success status
 */
export const addToWaitlist = async (formData: WaitlistFormData) => {
  try {
    // Check if email is already on waitlist
    const isAlreadyOnWaitlist = await isEmailOnWaitlist(formData.email);
    if (isAlreadyOnWaitlist) {
      return { success: false, error: "Email is already on the waitlist" };
    }

    // Store in database first
    const entry = await addWaitlistEntry({
      email: formData.email,
      name: formData.name,
      company: formData.company ?? null,
      role: formData.role ?? null,
      projectType: formData.projectType ?? null,
      timeline: formData.timeline ?? null,
      interests: formData.interests ?? null,
      source: "website",
    });

    // If database is not available, entry will be null but we don't fail
    if (!entry) {
      console.warn("Database not available, waitlist entry not saved to database");
    }

    // Add to Resend audience if configured. The feature check is what makes
    // DISABLE_RESEND stop the call while the entry above still gets recorded.
    if (env.RESEND_AUDIENCE_ID && resend && isFeatureEnabled("RESEND")) {
      try {
        await resend.contacts.create({
          email: formData.email,
          firstName: formData.name.split(" ")[0],
          lastName: formData.name.split(" ").slice(1).join(" ") || undefined,
          audienceId: env.RESEND_AUDIENCE_ID,
          unsubscribed: false,
        });
      } catch (resendError) {
        console.warn("Failed to add to Resend audience:", resendError);
        // Continue even if Resend fails - we have the data in our database
      }
    }

    // Send welcome email if configured. Same best-effort treatment: a disabled
    // feature skips the send and leaves the signup intact.
    if (env.RESEND_API_KEY && resend && isFeatureEnabled("RESEND")) {
      try {
        await resend.emails.send({
          from: env.RESEND_FROM_EMAIL ?? "Shipkit <noreply@shipkit.io>",
          to: formData.email,
          // The footer asks people to reply to get off the list, and `from` may be a noreply address.
          replyTo: siteConfig.email.support,
          subject: "Welcome to the Shipkit Waitlist! 🚀",
          html: `
						<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
							<h1 style="color: #2563eb;">Welcome to Shipkit, ${formData.name.split(" ")[0]}!</h1>
							<p>Thanks for joining the Shipkit waitlist. We'll email you when there is news worth your time.</p>

							<p>In the meantime, follow us on <a href="https://twitter.com/lacybuilds">Twitter</a> for the latest updates!</p>

							<p>Best regards,<br>The Shipkit Team</p>

							<hr style="margin: 20px 0; border: none; border-top: 1px solid #e5e7eb;">
							<p style="font-size: 12px; color: #6b7280;">
								You're receiving this email because you joined the Shipkit waitlist.
								Reply to this email and we will take you off the list.
							</p>
						</div>
					`,
        });
      } catch (emailError) {
        console.warn("Failed to send welcome email:", emailError);
        // Continue even if email fails - user is still on waitlist
      }
    }

    return { success: true };
  } catch (error: unknown) {
    if (error instanceof Error) {
      console.error("Error adding to waitlist:", error.message);
      return { success: false, error: error.message };
    }
    console.error("Error adding to waitlist:", error);
    return { success: false, error: "An unknown error occurred" };
  }
};

/**
 * Simple email-only waitlist signup (for the hero form)
 * @param email - The email address
 * @returns A promise that resolves with success status
 */
export const addToWaitlistSimple = async (email: string) => {
  const emailParts = email.split("@");
  const name = emailParts.length > 0 ? emailParts[0]! : email;
  return addToWaitlist({
    email,
    name, // Use email prefix as fallback name
  });
};
