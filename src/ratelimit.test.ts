import { describe, expect, it } from "vitest";
import { rateLimitedUntil, UNKNOWN_RESET_MS } from "./ratelimit.js";

const MIN = 60_000;
const blocked = (resetsAtMs: number | null) => ({
  status: "blocked" as const,
  windows: [{ status: "blocked" as const, resetsAtMs }],
});

describe("rateLimitedUntil", () => {
  it("waits for the latest reset of a blocked window", () => {
    const reports = [
      { state: blocked(30 * MIN), rejected: false, at: 0 },
      { state: blocked(90 * MIN), rejected: true, at: 5 * MIN },
    ];
    expect(rateLimitedUntil(reports, 10 * MIN)).toBe(90 * MIN);
  });

  it("is not limited once the reset has passed, or when windows are only warning", () => {
    expect(rateLimitedUntil([{ state: blocked(30 * MIN), rejected: true, at: 0 }], 31 * MIN)).toBeNull();
    const warning = { status: "warning" as const, windows: [{ status: "warning" as const, resetsAtMs: 60 * MIN }] };
    expect(rateLimitedUntil([{ state: warning, rejected: false, at: 0 }], MIN)).toBeNull();
    expect(rateLimitedUntil([], MIN)).toBeNull();
  });

  it("trusts a limit without a reset time for a while", () => {
    const reports = [{ state: null, rejected: true, at: 10 * MIN }];
    expect(rateLimitedUntil(reports, 11 * MIN)).toBe(10 * MIN + UNKNOWN_RESET_MS);
    expect(rateLimitedUntil(reports, 10 * MIN + UNKNOWN_RESET_MS)).toBeNull();
    expect(rateLimitedUntil([{ state: blocked(null), rejected: false, at: 0 }], MIN)).toBe(UNKNOWN_RESET_MS);
  });
});
