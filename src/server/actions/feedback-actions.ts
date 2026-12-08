"use server";

import { z } from "zod";
import { getClientIp } from "@/lib/client-ip";
import { createFeedback } from "@/server/services/feedback-service";

const feedbackSchema = z.object({
  content: z.string().min(1, "Feedback cannot be empty"),
  source: z.enum(["dialog", "popover"]),
  // Zod v4 requires an explicit key schema for `record`.
  metadata: z.record(z.string(), z.unknown()).optional(),
  timeOnPageMs: z.number().nonnegative().optional(),
  email: z.string().email().optional(),
});

export const submitFeedback = async (input: z.infer<typeof feedbackSchema>) => {
  try {
    const validatedInput = feedbackSchema.parse(input);
    const result = await createFeedback(validatedInput, { ip: await getClientIp() });
    return result; // Return the FeedbackResult directly
  } catch (error) {
    console.error("Error submitting feedback:", error);
    return {
      success: false,
      error: error instanceof Error ? error.message : "Failed to submit feedback",
    };
  }
};
