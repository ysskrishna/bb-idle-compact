import { describe, expect, it } from "vitest";
import {
  addEntry,
  awaitingReturn,
  fillReturnUsage,
  LOG_RETENTION_MS,
  type LogEntry,
  MAX_ENTRIES,
  markReturned,
  parseLog,
  STATS_WINDOW_MS,
  stats,
} from "./log.js";

const DAY = 24 * 60 * 60_000;
const entry = (over: Partial<LogEntry> = {}): LogEntry => ({
  threadId: "t1",
  provider: "codex",
  kind: "warm",
  tokensBefore: 400_000,
  tokensAfter: 60_000,
  at: 1_000,
  returnedAt: null,
  returnUncachedTokens: null,
  returnCacheReadTokens: null,
  returnCacheWriteTokens: null,
  ...over,
});
const row = (createdAt: number, inputTokens: number, cachedInputTokens: number, read?: number, write?: number) => ({
  createdAt,
  inputTokens,
  cachedInputTokens,
  cacheReadInputTokens: read ?? null,
  cacheWriteInputTokens: write ?? null,
});

describe("addEntry", () => {
  it("drops entries older than 90 days and caps the list", () => {
    const now = 100 * DAY;
    const old = entry({ at: now - LOG_RETENTION_MS - 1 });
    const kept = entry({ at: now - LOG_RETENTION_MS });
    expect(addEntry([old, kept], entry({ at: now }), now)).toHaveLength(2);
    const many = Array.from({ length: MAX_ENTRIES }, (_, i) => entry({ at: now - i }));
    const next = addEntry(many, entry({ at: now, threadId: "last" }), now);
    expect(next).toHaveLength(MAX_ENTRIES);
    expect(next.at(-1)?.threadId).toBe("last");
  });
});

describe("awaitingReturn and markReturned", () => {
  it("tracks only the thread's latest compaction until the next turn", () => {
    const log = [entry({ at: 1 }), entry({ threadId: "t2", at: 2 }), entry({ at: 3 })];
    expect(awaitingReturn(log, "t1")?.at).toBe(3);
    const returned = markReturned(log, "t1", 50);
    expect(returned?.[2]?.returnedAt).toBe(50);
    expect(returned?.[0]?.returnedAt).toBeNull();
    expect(awaitingReturn(returned ?? [], "t1")).toBeNull();
    expect(markReturned(returned ?? [], "t1", 60)).toBeNull();
    expect(awaitingReturn(log, "unknown")).toBeNull();
  });
});

describe("fillReturnUsage", () => {
  // A return turn of three requests: two tool calls finished at 250 and 350.
  it("records a Codex return's first request, not the later ones in the same turn", () => {
    const log = [entry({ returnedAt: 100 })];
    const rows = [
      row(400, 72_000, 66_000),
      row(300, 70_000, 65_000),
      row(200, 62_000, 1_000),
      row(50, 400_000, 390_000),
    ];
    const next = fillReturnUsage(log, "t1", rows, 250);
    expect(next?.[0]).toMatchObject({
      returnUncachedTokens: 61_000,
      returnCacheReadTokens: 1_000,
      returnCacheWriteTokens: 0,
    });
    expect(fillReturnUsage(next ?? [], "t1", rows, 250)).toBeNull();
    // Caught late, the first report BB still has is a later request's: not the first request.
    expect(fillReturnUsage(log, "t1", rows.slice(0, 2), 250)).toBeNull();
  });
  it("records a Claude Code return only when its one report per turn covers a single request", () => {
    const claude = [entry({ provider: "claude", returnedAt: 100 })];
    // Cache reads and writes arrive added together in cachedInputTokens; the split fields tell them apart.
    const turn = [row(400, 12, 300_647, 258_547, 42_100)];
    expect(fillReturnUsage(claude, "t1", turn, 250)).toBeNull();
    expect(fillReturnUsage(claude, "t1", turn, null)?.[0]).toMatchObject({
      returnUncachedTokens: 12,
      returnCacheReadTokens: 258_547,
      returnCacheWriteTokens: 42_100,
    });
    expect(fillReturnUsage(claude, "t1", [row(400, 12, 300_647)], null)).toBeNull();
  });
  it("waits for a return and for a report after it", () => {
    expect(fillReturnUsage([entry()], "t1", [row(5_000, 1, 0)], null)).toBeNull();
    expect(fillReturnUsage([entry({ returnedAt: 100 })], "t1", [], null)).toBeNull();
  });
});

describe("parseLog", () => {
  it("loads entries stored before the return usage was split", () => {
    const { returnUncachedTokens, returnCacheReadTokens, returnCacheWriteTokens, ...old } = entry({ returnedAt: 100 });
    const stored = [{ ...old, returnInputTokens: 2_800_000, returnCachedInputTokens: 2_700_000 }];
    const [loaded] = parseLog(stored);
    expect(loaded).toMatchObject({
      ...old,
      returnUncachedTokens: null,
      returnCacheReadTokens: null,
      returnCacheWriteTokens: null,
    });
    // The old whole-turn totals do not count as the first request.
    expect(stats(parseLog(stored), 1_000).tokensNotReRead).toBe(400_000 - 60_000);
    expect(parseLog(undefined)).toEqual([]);
  });
});

describe("stats", () => {
  it("counts the last 30 days and only returned compactions as tokens not re-read", () => {
    const now = 40 * DAY;
    const log = [
      entry({ at: now - STATS_WINDOW_MS - 1, returnedAt: 1 }),
      entry({ at: now - DAY, returnedAt: now }),
      entry({ at: now - DAY, kind: "cold", tokensBefore: 200_000, tokensAfter: 50_000, returnedAt: now }),
      entry({ at: now - DAY, kind: "manual" }),
      // Measured: the first request read 2,000 uncached and wrote 48,000 to the cache.
      entry({
        at: now - DAY,
        returnedAt: now,
        returnUncachedTokens: 2_000,
        returnCacheReadTokens: 9_000,
        returnCacheWriteTokens: 48_000,
      }),
    ];
    expect(stats(log, now)).toEqual({
      compactions: 4,
      tokensNotReRead: 340_000 + 150_000 + 350_000,
      beforeExpiry: 2,
      onReturn: 1,
      manual: 1,
    });
    expect(stats([], now).compactions).toBe(0);
  });
});
