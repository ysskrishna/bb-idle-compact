// Logs what the first request after returning to a compacted thread read and
// wrote. BB has no per-request usage field, so this reads the first usage
// report after the return, caught while the return turn runs.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { fillReturnUsage, type LogEntry } from "./log.js";
import { firstToolAt, MAX_EVENT_PAGE, tokenUsage } from "./server-facts.js";

interface LogAccess {
  read: () => Promise<LogEntry[]>;
  /** Read-modify-write the log; `update` returns null to leave it unchanged. */
  update: (update: (entries: LogEntry[]) => LogEntry[] | null) => Promise<void>;
}

export function createReturnUsage(bb: BbPluginApi, log: LogAccess) {
  /** Threads whose return turn after a compaction has not reported its first request yet. */
  const awaiting = new Set<string>();

  /** Log the return turn's first request once BB reports usage for it; one try per return. */
  async function record(threadId: string) {
    if (!awaiting.has(threadId)) return;
    const entry = [...(await log.read())].reverse().find((e) => e.threadId === threadId);
    const returnedAt = entry?.returnedAt ?? null;
    if (returnedAt === null) return;
    const [rows, toolAt] = await Promise.all([
      tokenUsage(bb, threadId, MAX_EVENT_PAGE),
      firstToolAt(bb, threadId, returnedAt),
    ]);
    if (!rows.some((r) => r.createdAt >= returnedAt) || !awaiting.delete(threadId)) return;
    // A full page that is all newer than the return cannot show its first
    // report, or whether a tool call came before it.
    if (toolAt === "unknown") return;
    if (rows.length === MAX_EVENT_PAGE && rows.every((r) => r.createdAt >= returnedAt)) return;
    await log.update((entries) => fillReturnUsage(entries, threadId, rows, toolAt));
  }

  return {
    /** A turn returned to the thread's latest compaction. */
    returned: (threadId: string) => awaiting.add(threadId),
    /** Try now; on idle, try a last time and stop waiting. */
    record: async (threadId: string, final: boolean) => {
      try {
        await record(threadId);
      } catch (error) {
        bb.log.warn(`could not read return usage of ${threadId}: ${String(error)}`);
      }
      if (final) awaiting.delete(threadId);
    },
    forget: (threadId: string) => awaiting.delete(threadId),
  };
}
