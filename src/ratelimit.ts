// Whether a provider is rate limited right now, from the snapshots BB reports.
// A compaction started while the provider is blocked fails within seconds and
// spends nothing (docs/gains-audit.md), so warm compaction waits for the reset.

type LimitStatus = "allowed" | "blocked" | "unknown" | "warning";

/** The parts of BB's provider rate-limit state this plugin reads. */
interface RateLimitState {
  status: LimitStatus;
  windows: ReadonlyArray<{ status: LimitStatus; resetsAtMs: number | null }>;
}

export interface LimitReport {
  /** The provider's snapshot, or null when it reported none. */
  state: RateLimitState | null;
  /** A turn failed because of a rate limit. */
  rejected: boolean;
  /** When BB received the report. */
  at: number;
}

/** How long to wait when a limit is reported without a reset time. */
export const UNKNOWN_RESET_MS = 15 * 60_000;

function blockedUntil(report: LimitReport, now: number): number | null {
  const windows = report.state?.windows ?? [];
  const resets = windows.flatMap((w) => (w.status === "blocked" && w.resetsAtMs !== null ? [w.resetsAtMs] : []));
  if (resets.length > 0) {
    const until = Math.max(...resets);
    return until > now ? until : null;
  }
  // Blocked with no reset known: trust it for a while, then try again.
  const blocked = report.rejected || report.state?.status === "blocked" || windows.some((w) => w.status === "blocked");
  const until = report.at + UNKNOWN_RESET_MS;
  return blocked && until > now ? until : null;
}

/** When the latest limit among the reports lifts, or null when none applies now. */
export function rateLimitedUntil(reports: readonly LimitReport[], now: number): number | null {
  const times = reports.flatMap((report) => {
    const until = blockedUntil(report, now);
    return until === null ? [] : [until];
  });
  return times.length > 0 ? Math.max(...times) : null;
}
