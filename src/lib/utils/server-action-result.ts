/**
 * zsa's `createServerAction()` resolves to a `[data, error]` tuple, not the
 * bare object its handler returns. A caller that branches on the zsa `error`
 * and on `data.ok === true` has no branch left for the shape a failing handler
 * actually produces, `[{ ok: false, error: "..." }, null]`, so the submit ends
 * in silence and the message the server took care to write is discarded
 * (LAC-5169).
 *
 * Normalize both the tuple and the bare object into one verdict so a form has
 * a single place that decides what the user sees, and so an unrecognized shape
 * fails closed rather than quietly.
 */

export interface ActionOutcome {
  /** True only when the handler explicitly reported success. */
  ok: boolean;
  /** A message meant for the user, when the action supplied one. */
  error?: string;
}

function readMessage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function readOutcome(value: unknown): ActionOutcome | undefined {
  if (!value || typeof value !== "object" || !("ok" in value)) return undefined;
  const { ok, error } = value as { ok?: unknown; error?: unknown };
  return { ok: ok === true, error: readMessage(error) };
}

export function normalizeActionResult(result: unknown): ActionOutcome {
  if (Array.isArray(result)) {
    const [data, error] = result as [unknown, unknown];
    if (error) {
      const message = typeof error === "object" ? (error as { message?: unknown }).message : error;
      return { ok: false, error: readMessage(message) };
    }
    return readOutcome(data) ?? { ok: false };
  }

  return readOutcome(result) ?? { ok: false };
}
