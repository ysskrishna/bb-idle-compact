// Reads what the policy needs about one thread from BB.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { type Provider, providerOf, type Settings, type ThreadFacts, ttlFor } from "./policy.js";
import type { UsageRow } from "./log.js";
import type { LimitReport } from "./ratelimit.js";

interface TokenUsageRow extends UsageRow {
  promptCacheTtlMs: number | null;
}

/** Turn items that are not tool calls, so finishing one does not start another request. */
const NOT_TOOLS = new Set(["agentMessage", "reasoning", "userMessage", "plan", "planSteps", "contextCompaction"]);

/** BB rejects event pages larger than this. */
export const MAX_EVENT_PAGE = 100;

/** Token usage rows, newest first, at most MAX_EVENT_PAGE. */
export async function tokenUsage(bb: BbPluginApi, threadId: string, limit: number): Promise<TokenUsageRow[]> {
  const rows = await bb.sdk.threads.events.list({
    threadId,
    types: ["thread/tokenUsage/updated"],
    order: "desc",
    limit: String(Math.min(limit, MAX_EVENT_PAGE)),
  });
  return rows.flatMap((row) =>
    row.type === "thread/tokenUsage/updated"
      ? [
          {
            createdAt: row.createdAt,
            inputTokens: row.data.tokenUsage.last.inputTokens,
            cachedInputTokens: row.data.tokenUsage.last.cachedInputTokens,
            cacheReadInputTokens: row.data.tokenUsage.last.cacheReadInputTokens ?? null,
            cacheWriteInputTokens: row.data.tokenUsage.last.cacheWriteInputTokens ?? null,
            promptCacheTtlMs: row.data.tokenUsage.promptCacheTtlMs ?? null,
          },
        ]
      : [],
  );
}

/**
 * When the first tool call finished at or after `since`, or null. "unknown"
 * when a full page is all at or after `since`: the first call may be older.
 */
export async function firstToolAt(
  bb: BbPluginApi,
  threadId: string,
  since: number,
): Promise<number | null | "unknown"> {
  const rows = await bb.sdk.threads.events.list({
    threadId,
    types: ["item/completed"],
    order: "desc",
    limit: String(MAX_EVENT_PAGE),
  });
  if (rows.length === MAX_EVENT_PAGE && rows.every((row) => row.createdAt >= since)) return "unknown";
  const tools = rows.filter(
    (row) => row.type === "item/completed" && row.createdAt >= since && !NOT_TOOLS.has(row.data.item.type),
  );
  return tools.at(-1)?.createdAt ?? null;
}

/** When someone last sent the thread a message, or null. */
export async function lastUserTurnAt(bb: BbPluginApi, threadId: string): Promise<number | null> {
  const rows = await bb.sdk.threads.events.list({
    threadId,
    types: ["client/turn/requested"],
    order: "desc",
    limit: String(MAX_EVENT_PAGE),
  });
  const user = rows.find((row) => row.type === "client/turn/requested" && row.data.initiator === "user");
  return user?.createdAt ?? null;
}

/** When the thread last reported a compaction, or null. */
export async function lastCompactedAt(bb: BbPluginApi, threadId: string): Promise<number | null> {
  const rows = await bb.sdk.threads.events.list({
    threadId,
    types: ["thread/compacted"],
    order: "desc",
    limit: "1",
  });
  return rows[0]?.createdAt ?? null;
}

/** BB reports the context size a moment after a turn ends; wait up to 15 s for it. */
const SETTLE_TRIES = 10;
const SETTLE_INTERVAL_MS = 1_500;

/** The context size after a compaction that started at `startedAt`, or null when it did not compact. */
export async function compactedSize(
  bb: BbPluginApi,
  threadId: string,
  startedAt: number,
  tokensBefore: number,
): Promise<number | null> {
  let after: number | null = null;
  let compacted = false;
  for (let attempt = 0; attempt < SETTLE_TRIES; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, SETTLE_INTERVAL_MS));
    const [context, compactedAt] = await Promise.all([
      bb.sdk.threads.context({ threadId }),
      lastCompactedAt(bb, threadId),
    ]);
    after = context.usage?.usedTokens ?? null;
    compacted = (compactedAt !== null && compactedAt >= startedAt) || (after !== null && after < tokensBefore);
    if (after !== null && after < tokensBefore) break;
  }
  return compacted ? after : null;
}

/** The thread's latest provider rate-limit snapshot, or null. */
export async function lastRateLimits(bb: BbPluginApi, threadId: string): Promise<LimitReport | null> {
  const rows = await bb.sdk.threads.events.list({
    threadId,
    types: ["provider/rateLimits/updated"],
    order: "desc",
    limit: "1",
  });
  const row = rows[0];
  if (row?.type !== "provider/rateLimits/updated") return null;
  return { state: row.data.rateLimits, rejected: false, at: row.createdAt };
}

async function lastTurnCompletedAt(bb: BbPluginApi, threadId: string): Promise<number | null> {
  const rows = await bb.sdk.threads.events.list({
    threadId,
    types: ["turn/completed"],
    order: "desc",
    limit: "1",
  });
  return rows[0]?.createdAt ?? null;
}

/** When the thread's prompt cache was last used, and how long it lives. */
interface Timing {
  provider: Provider;
  lastUsageAt: number | null;
  ttlMs: number;
}

/**
 * Cache timing only. It does not depend on the context size, which BB reports
 * a moment after a turn ends, so it is safe to read when the thread goes idle.
 */
export async function loadTiming(
  bb: BbPluginApi,
  threadId: string,
  providerId: string,
  settings: Settings,
  learnedTtlMs: number | null,
): Promise<Timing | null> {
  const provider = providerOf(providerId);
  if (provider === null) return null;
  const [usage, lastTurnAt] = await Promise.all([tokenUsage(bb, threadId, 1), lastTurnCompletedAt(bb, threadId)]);
  const last = usage[0] ?? null;
  // A turn's usage can be reported late or not at all, so the cache's last
  // use is the newer of the last usage report and the last finished turn.
  const times = [last?.createdAt, lastTurnAt].filter((t): t is number => typeof t === "number");
  return {
    provider,
    lastUsageAt: times.length > 0 ? Math.max(...times) : null,
    ttlMs: ttlFor(provider, settings, last?.promptCacheTtlMs ?? null, learnedTtlMs),
  };
}

interface LoadedFacts {
  facts: ThreadFacts;
  /** BB's own compactExpiredCache experiment is handling this thread's cold return. */
  builtinOffer: boolean;
}

export async function loadFacts(
  bb: BbPluginApi,
  threadId: string,
  providerId: string,
  settings: Settings,
  learnedTtlMs: number | null,
): Promise<LoadedFacts | null> {
  const [context, timing] = await Promise.all([
    bb.sdk.threads.context({ threadId }),
    loadTiming(bb, threadId, providerId, settings, learnedTtlMs),
  ]);
  if (timing === null || context.usage === null) return null;
  return {
    facts: {
      ...timing,
      usedTokens: context.usage.usedTokens,
      contextWindow: context.usage.modelContextWindow,
    },
    builtinOffer: context.usage.compactionOfferAt !== undefined,
  };
}
