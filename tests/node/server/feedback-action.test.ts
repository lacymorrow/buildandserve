import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-10159 (LAC-9922 step 5). Feedback no longer sends its own mail. The action must hand the
 * service the visitor's IP, the browser's dwell and kind "feedback", and a refusal must fall back
 * to the visitor's mail client instead of claiming it went.
 */

const sendViaMailService = vi.fn(async () => ({ ok: true, id: "em_1" }) as const);

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers({ "x-forwarded-for": "203.0.113.50, 10.0.0.1" })),
}));
vi.mock("@/server/db", () => ({ db: undefined }));
vi.mock("@/lib/mail-service", async () => {
  const actual = await vi.importActual<typeof import("@/lib/mail-service")>("@/lib/mail-service");
  return { ...actual, sendViaMailService };
});

const { submitFeedback } = await import("@/server/actions/feedback-actions");
const lastCall = () => sendViaMailService.mock.calls[0]?.[0] as unknown as Record<string, unknown>;

describe("submitFeedback", () => {
  beforeEach(() => {
    sendViaMailService.mockClear();
    sendViaMailService.mockResolvedValue({ ok: true, id: "em_1" });
  });

  it("sends kind feedback with the visitor IP and the dwell", async () => {
    const result = await submitFeedback({
      content: "Search is hard to find",
      source: "popover",
      timeOnPageMs: 8000,
    });
    expect(result).toMatchObject({ success: true, requiresEmailFallback: false });
    expect(lastCall()).toMatchObject({
      kind: "feedback",
      message: "Search is hard to find",
      ip: "203.0.113.50",
      timeOnPageMs: 8000,
    });
  });

  it("forwards an optional email so a sentinel run reaches the test inbox", async () => {
    await submitFeedback({
      content: "hello",
      source: "dialog",
      timeOnPageMs: 0,
      email: "test@test.com",
    });
    expect(lastCall()).toMatchObject({ email: "test@test.com" });
  });

  it("falls back to mailto when the service refuses", async () => {
    sendViaMailService.mockResolvedValue({ ok: false, error: "nope" } as never);
    const result = await submitFeedback({
      content: "hello",
      source: "popover",
      timeOnPageMs: 8000,
    });
    expect(result).toMatchObject({ success: true, requiresEmailFallback: true });
    expect((result as { mailtoLink?: string }).mailtoLink).toMatch(/^mailto:/);
  });

  it("rejects an invalid email before any send", async () => {
    const result = await submitFeedback({ content: "hello", source: "popover", email: "nope" });
    expect(result.success).toBe(false);
    expect(sendViaMailService).not.toHaveBeenCalled();
  });
});
