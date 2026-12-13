// The compaction log: one entry per compaction this plugin ran. It feeds the
// "Compacted" pill, the settings page's 30-day stats, and the gains audit.
// Pure functions only; the server stores the list in plugin storage.
import type { Provider } from "./policy.js";

export type CompactionKind = "warm" | "cold" | "manual";

export interface LogEntry {
  threadId: string;
  provider: Provider;
  kind: CompactionKind;
  tokensBefore: number;
  tokensAfter: number;
  /** When the compaction finished. */
  at: number;
  /** When the next turn after the compaction started; null until then. */
  returnedAt: number | null;
  /**
   * The first request after returning, when BB's usage report covers it alone:
   * input read at full price, read from the prompt cache, and written to it.
   */
  returnUncachedTokens: number | null;
  returnCacheReadTokens: number | null;
  returnCacheWriteTokens: number | null;
}

export const LOG_RETENTION_MS = 90 * 24 * 60 * 60_000;
export const STATS_WINDOW_MS = 30 * 24 * 60 * 60_000;
/** Keeps the stored list well under BB's 256 KB limit per storage value. */
export const MAX_ENTRIES = 600;

/**
 * Read the stored log. Entries written before the return usage was split lack
 * the split fields; their old whole-turn totals stay stored but unused.
 */
export function parseLog(stored: readonly Partial<LogEntry>[] | null | undefined): LogEntry[] {
  return (stored ?? []).map((entry) => ({
    ...entry,
    returnUncachedTokens: entry.returnUncachedTokens ?? null,
    returnCacheReadTokens: entry.returnCacheReadTokens ?? null,
    returnCacheWriteTokens: entry.returnCacheWriteTokens ?? null,
  })) as LogEntry[];
}

function prune(entries: readonly LogEntry[], now: number): LogEntry[] {
  return entries.filter((entry) => now - entry.at <= LOG_RETENTION_MS).slice(-MAX_ENTRIES);
}

export function addEntry(entries: readonly LogEntry[], entry: LogEntry, now: number): LogEntry[] {
  return prune([...entries, entry], now);
}

function latestIndex(entries: readonly LogEntry[], threadId: string): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.threadId === threadId) return i;
  }
  return -1;
}

/** The thread's latest compaction while nobody has sent a message since. */
export function awaitingReturn(entries: readonly LogEntry[], threadId: string): LogEntry | null {
  const entry = entries[latestIndex(entries, threadId)];
  return entry !== undefined && entry.returnedAt === null ? entry : null;
}

/** A new turn started: the thread's latest compaction is no longer news. */
export function markReturned(entries: readonly LogEntry[], threadId: string, now: number): LogEntry[] | null {
  const index = latestIndex(entries, threadId);
  const entry = entries[index];
  if (entry === undefined || entry.returnedAt !== null) return null;
  return entries.map((e, i) => (i === index ? { ...e, returnedAt: now } : e));
}

export interface UsageRow {
  createdAt: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheReadInputTokens: number | null;
  cacheWriteInputTokens: number | null;
}

interface SplitUsage {
  uncached: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * One usage report split into input read at full price, read from the cache
 * and written to it. Claude Code counts cache reads and writes outside
 * `inputTokens` and adds both into `cachedInputTokens`; Codex counts them
 * inside `inputTokens`, and `cachedInputTokens` is cache reads alone. Null
 * when a Claude Code report does not tell reads from writes.
 */
function splitUsage(provider: Provider, row: UsageRow): SplitUsage | null {
  if (provider === "claude") {
    if (row.cacheReadInputTokens === null || row.cacheWriteInputTokens === null) return null;
    return { uncached: row.inputTokens, cacheRead: row.cacheReadInputTokens, cacheWrite: row.cacheWriteInputTokens };
  }
  const cacheRead = row.cacheReadInputTokens ?? row.cachedInputTokens;
  const cacheWrite = row.cacheWriteInputTokens ?? 0;
  return { uncached: Math.max(0, row.inputTokens - cacheRead - cacheWrite), cacheRead, cacheWrite };
}

/**
 * Record what the first request after returning read and wrote. `rows` are
 * the thread's token usage reports, newest first; `firstToolAt` is when the
 * return turn's first tool call finished, which started a second request.
 * Claude Code reports a turn once, summed over all its requests, so its report
 * is the first request only when the turn ran no tool. Codex reports each
 * request, so its first report after returning is the first request. Returns
 * null when there is nothing to record (yet).
 */
export function fillReturnUsage(
  entries: readonly LogEntry[],
  threadId: string,
  rows: readonly UsageRow[],
  firstToolAt: number | null,
): LogEntry[] | null {
  const index = latestIndex(entries, threadId);
  const entry = entries[index];
  if (entry === undefined || entry.returnedAt === null || entry.returnUncachedTokens !== null) return null;
  const returnedAt = entry.returnedAt;
  const first = rows.filter((row) => row.createdAt >= returnedAt).at(-1);
  if (first === undefined) return null;
  const alone = firstToolAt === null || (entry.provider === "codex" && first.createdAt <= firstToolAt);
  const split = alone ? splitUsage(entry.provider, first) : null;
  if (split === null) return null;
  return entries.map((e, i) =>
    i === index
      ? {
          ...e,
          returnUncachedTokens: split.uncached,
          returnCacheReadTokens: split.cacheRead,
          returnCacheWriteTokens: split.cacheWrite,
        }
      : e,
  );
}

/**
 * Context tokens the first request after returning did not have to read at
 * full price. Measured from that request's uncached input and cache write
 * when logged; otherwise the context the compaction removed.
 */
function notReRead(entry: LogEntry): number {
  const coldRead =
    entry.returnUncachedTokens !== null && entry.returnCacheWriteTokens !== null
      ? entry.returnUncachedTokens + entry.returnCacheWriteTokens
      : entry.tokensAfter;
  return Math.max(0, entry.tokensBefore - coldRead);
}

interface LogStats {
  compactions: number;
  /** Context tokens the next message did not have to read, over compactions someone returned to. */
  tokensNotReRead: number;
  beforeExpiry: number;
  onReturn: number;
  manual: number;
}

export function stats(entries: readonly LogEntry[], now: number): LogStats {
  const recent = entries.filter((entry) => now - entry.at <= STATS_WINDOW_MS);
  return {
    compactions: recent.length,
    tokensNotReRead: recent
      .filter((entry) => entry.returnedAt !== null)
      .reduce((sum, entry) => sum + notReRead(entry), 0),
    beforeExpiry: recent.filter((entry) => entry.kind === "warm").length,
    onReturn: recent.filter((entry) => entry.kind === "cold").length,
    manual: recent.filter((entry) => entry.kind === "manual").length,
  };
}
