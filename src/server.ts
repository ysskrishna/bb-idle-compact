// Idle Compact: compacts large idle Claude Code and Codex threads around
// prompt cache expiry, so a returning question does not re-read the whole
// context at full price.
import type { BbPluginApi, MessageDispatchHookDecision } from "@get-bb/plugin-sdk";
import { rpcContract, SETTINGS_CHANGED, STATUS_CHANGED, type ThreadStatus } from "./contract.js";
import {
  lastCompactedAt,
  lastRateLimits,
  lastUserTurnAt,
  loadFacts,
  loadTiming,
  MAX_EVENT_PAGE,
  tokenUsage,
} from "./server-facts.js";
import { formatTokens } from "./format.js";
import { addEntry, awaitingReturn, type CompactionKind, type LogEntry, markReturned, parseLog, stats } from "./log.js";
import { evaluate, type Provider, providerOf, type Settings, warmDueAt } from "./policy.js";
import { type LimitReport, rateLimitedUntil } from "./ratelimit.js";
import { createInboxReader } from "./server-inbox.js";
import { createSettingsStore } from "./server-settings.js";
import { createReturnUsage } from "./server-usage.js";
import { threadStatus } from "./status.js";
import { addObservation, estimateTtl, type Observation, observe, summarize } from "./ttl.js";

const PROCEED: MessageDispatchHookDecision = { action: "proceed" };
const IDLE_KEY = "idle";
const OBS_KEY = "observations:codex";
const LOG_KEY = "log";
/** Forget idle records older than this; their caches are long gone. */
const IDLE_RETENTION_MS = 24 * 60 * 60_000;
/** BB reports the context size a moment after a turn ends; wait up to 15 s for it. */
const SETTLE_TRIES = 10;
const SETTLE_INTERVAL_MS = 1_500;
/** Start a warm compaction this long after a rate limit resets. */
const AFTER_RESET_MS = 30_000;

/** `compacted`: the idle came from this plugin's compaction, so the next turn misses the cache by design. */
type IdleRecords = Record<string, { at: number; providerId: string; compacted?: boolean }>;

interface Running {
  kind: CompactionKind;
  provider: Provider;
  tokensBefore: number;
  startedAt: number;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = createSettingsStore(bb);
  const inbox = createInboxReader(bb);
  const kv = bb.storage.kv;
  /** Compactions this plugin started and has not seen finish. */
  const running = new Map<string, Running>();
  /** Our compactions whose turn failed; BB's own retry may still finish them. */
  const failed = new Map<string, Running & { failedAt: number; retried?: boolean }>();
  /** The latest rate-limit report from a failed turn, per provider ID. */
  const limits = new Map<string, LimitReport>();
  /** Cold-return gate per thread: waiting on our compaction, or released. */
  const gate = new Map<string, "compacting" | "done">();
  const warmTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** When a turn this plugin did not start last began, per thread. */
  const lastActive = new Map<string, number>();
  /** Threads whose warm timer is checking whether to compact right now. */
  const firing = new Set<string>();

  // Storage writes are read-modify-write; run them one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  }
  const readLog = async () => parseLog(await kv.get<Partial<LogEntry>[]>(LOG_KEY));
  const readIdle = async () => (await kv.get<IdleRecords>(IDLE_KEY)) ?? {};
  const readObservations = async () => (await kv.get<Observation[]>(OBS_KEY)) ?? [];
  const learnedTtl = async () => estimateTtl(await readObservations());
  const returnUsage = createReturnUsage(bb, {
    read: readLog,
    update: (update) =>
      serial(async () => {
        const next = update(await readLog());
        if (next !== null) await kv.set(LOG_KEY, next);
      }),
  });

  function changed(threadId?: string) {
    bb.realtime.publish(STATUS_CHANGED, threadId === undefined ? {} : { threadId });
  }

  async function startCompaction(threadId: string, kind: CompactionKind, provider: Provider, tokensBefore: number) {
    running.set(threadId, { kind, provider, tokensBefore, startedAt: Date.now() });
    failed.delete(threadId);
    cancelWarm(threadId);
    changed(threadId);
    try {
      await bb.sdk.threads.compact({ threadId });
      bb.log.info(`compacting ${threadId} (${kind}, ${tokensBefore} tokens)`);
    } catch (error) {
      bb.log.warn(`compaction of ${threadId} failed to start: ${String(error)}`);
      running.delete(threadId);
      if (gate.get(threadId) === "compacting") gate.set(threadId, "done");
      changed(threadId);
      await bb.experimental_hooks.recheck("message.dispatch");
      throw error;
    }
  }

  /** Our compaction turn ended: log it if the context really was compacted. */
  async function finishCompaction(threadId: string, run: Running) {
    let after: number | null = null;
    let compacted = false;
    for (let attempt = 0; attempt < SETTLE_TRIES; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, SETTLE_INTERVAL_MS));
      const [context, compactedAt] = await Promise.all([
        bb.sdk.threads.context({ threadId }),
        lastCompactedAt(bb, threadId),
      ]);
      after = context.usage?.usedTokens ?? null;
      compacted =
        (compactedAt !== null && compactedAt >= run.startedAt) || (after !== null && after < run.tokensBefore);
      if (after !== null && after < run.tokensBefore) break;
    }
    if (!compacted || after === null) {
      bb.log.warn(`compaction of ${threadId} ended without a smaller context`);
      return;
    }
    const tokensAfter = after;
    await serial(async () => {
      const now = Date.now();
      // A message sent while waiting for the size already ended the "Compacted" state.
      const startedAt = lastActive.get(threadId);
      const entry: LogEntry = {
        threadId,
        provider: run.provider,
        kind: run.kind,
        tokensBefore: run.tokensBefore,
        tokensAfter,
        at: now,
        returnedAt: startedAt !== undefined && startedAt > run.startedAt ? startedAt : null,
        returnUncachedTokens: null,
        returnCacheReadTokens: null,
        returnCacheWriteTokens: null,
      };
      await kv.set(LOG_KEY, addEntry(await readLog(), entry, now));
    });
    changed(threadId);
    bb.realtime.publish(SETTINGS_CHANGED, {});
  }

  // Cold return: hold the user's message, compact, then let it through.
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    if (ctx.initiator !== "user" || ctx.attempt !== "start-turn") return PROCEED;
    const id = ctx.thread.id;
    const state = gate.get(id);
    if (state === "done") {
      gate.delete(id);
      return PROCEED;
    }
    if (state === "compacting") {
      return { action: "wait", reason: "Compacting the expired context first" };
    }
    const s = await settings.get();
    if (!s.coldReturn) return PROCEED;
    if (ctx.thread.status !== "idle" || providerOf(ctx.thread.providerId) === null) return PROCEED;
    try {
      const loaded = await loadFacts(bb, id, ctx.thread.providerId, s, await learnedTtl());
      if (loaded === null) return PROCEED;
      // BB's own experiment already compacts Claude Code threads on return.
      if (loaded.facts.provider === "claude" && loaded.builtinOffer) return PROCEED;
      const verdict = evaluate(loaded.facts, s, Date.now());
      if (!verdict.qualifies || !verdict.expired) return PROCEED;
      gate.set(id, "compacting");
      const { provider, usedTokens } = loaded.facts;
      // Start outside the hook pass: compaction needs the dispatch lock released.
      setTimeout(() => {
        startCompaction(id, "cold", provider, usedTokens).catch(() => {});
      }, 0);
      return {
        action: "wait",
        reason: `Compacting ${formatTokens(usedTokens)} tokens first: the prompt cache expired`,
      };
    } catch (error) {
      bb.log.warn(`cold-return check failed for ${id}: ${String(error)}`);
      return PROCEED;
    }
  });

  async function recordCodexObservation(threadId: string, previousIdleAt: number) {
    const rows = await tokenUsage(bb, threadId, MAX_EVENT_PAGE);
    // A full page that is all newer than the gap cannot show the first request after it.
    if (rows.length === MAX_EVENT_PAGE && rows.every((r) => r.createdAt > previousIdleAt)) return;
    const first = rows.filter((r) => r.createdAt > previousIdleAt).at(-1);
    if (first === undefined) return;
    const next = observe(first.createdAt - previousIdleAt, first.inputTokens, first.cachedInputTokens, Date.now());
    if (next === null) return;
    await serial(async () => kv.set(OBS_KEY, addObservation(await readObservations(), next)));
  }

  function cancelWarm(threadId: string) {
    const timer = warmTimers.get(threadId);
    if (timer !== undefined) clearTimeout(timer);
    warmTimers.delete(threadId);
  }

  async function armWarm(threadId: string, providerId: string, idleAt: number, s: Settings) {
    cancelWarm(threadId);
    if (!s.warmIdle) return;
    // Arm from cache timing alone: BB reports the context size a moment after
    // the turn ends, so the size is checked when the timer fires.
    const timing = await loadTiming(bb, threadId, providerId, s, await learnedTtl());
    if (timing === null) return;
    const dueAt = warmDueAt(timing.lastUsageAt, timing.ttlMs, s, Date.now());
    // Another arm for this thread may have run during the awaits; keep one timer.
    cancelWarm(threadId);
    if (dueAt === null) return;
    scheduleWarm(threadId, providerId, idleAt, dueAt);
  }

  function scheduleWarm(threadId: string, providerId: string, idleAt: number, at: number) {
    cancelWarm(threadId);
    const timer = setTimeout(
      () => {
        warmTimers.delete(threadId);
        warmFire(threadId, providerId, idleAt).catch((error) =>
          bb.log.warn(`warm compaction of ${threadId} failed: ${String(error)}`),
        );
      },
      Math.max(0, at - Date.now()),
    );
    warmTimers.set(threadId, timer);
  }

  /**
   * A compaction started while the provider is rate limited fails within
   * seconds. Wait for the reset when the cache outlives it; true when waiting
   * or skipping.
   */
  async function rateLimited(threadId: string, providerId: string, idleAt: number, expiresAt: number | null) {
    const reports = [limits.get(providerId), await lastRateLimits(bb, threadId)].filter(
      (report): report is LimitReport => report !== undefined && report !== null,
    );
    // The thread may have moved on, or been archived or deleted, during the read.
    if ((await readIdle())[threadId]?.at !== idleAt) return true;
    const until = rateLimitedUntil(reports, Date.now());
    if (until === null) return false;
    const retryAt = until + AFTER_RESET_MS;
    const resets = new Date(until).toISOString();
    if (expiresAt !== null && retryAt < expiresAt) {
      bb.log.info(`rescheduling warm compaction of ${threadId}: ${providerId} is rate limited until ${resets}`);
      scheduleWarm(threadId, providerId, idleAt, retryAt);
    } else {
      bb.log.info(
        `skipping warm compaction of ${threadId}: ${providerId} is rate limited past cache expiry (${resets})`,
      );
      changed(threadId);
    }
    return true;
  }

  async function warmFire(threadId: string, providerId: string, idleAt: number) {
    if (firing.has(threadId)) return;
    firing.add(threadId);
    try {
      await warmCheckAndStart(threadId, providerId, idleAt);
    } finally {
      firing.delete(threadId);
    }
  }

  async function warmCheckAndStart(threadId: string, providerId: string, idleAt: number) {
    if ((await readIdle())[threadId]?.at !== idleAt) return; // newer activity since
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.status !== "idle" || thread.archivedAt !== null || running.has(threadId)) return;
    const s = await settings.get();
    if (!s.warmIdle) return;
    const loaded = await loadFacts(bb, threadId, providerId, s, await learnedTtl());
    if (loaded === null) return;
    const verdict = evaluate(loaded.facts, s, Date.now());
    if (!verdict.qualifies || verdict.expired) return;
    // The compaction turn would bring a filed thread back to Active and notify.
    // A return compacts it cold instead, once the user is back anyway.
    const skip = await inbox.warmSkipReason(threadId);
    if (skip !== null) {
      bb.log.info(`skipping warm compaction of ${threadId}: ${skip}`);
      changed(threadId);
      return;
    }
    if (await rateLimited(threadId, providerId, idleAt, verdict.expiresAt)) return;
    await startCompaction(threadId, "warm", loaded.facts.provider, loaded.facts.usedTokens);
  }

  async function rearmAll() {
    const s = await settings.get();
    const idle = await readIdle();
    for (const [threadId, { at, providerId }] of Object.entries(idle)) {
      await armWarm(threadId, providerId, at, s).catch(() => {});
    }
  }

  /**
   * The first turn after our failed compaction, unless someone sent a message
   * since the failure, is BB's retry of it, not a return. Any later turn is.
   */
  async function isRetry(threadId: string): Promise<boolean> {
    const pending = failed.get(threadId);
    if (pending === undefined) return false;
    const userAt = pending.retried === true ? null : await lastUserTurnAt(bb, threadId).catch(() => null);
    if (pending.retried !== true && (userAt === null || userAt < pending.failedAt)) {
      pending.retried = true;
      return true;
    }
    failed.delete(threadId);
    return false;
  }

  bb.events.on("thread.active", async ({ thread }) => {
    cancelWarm(thread.id);
    if (!running.has(thread.id) && !(await isRetry(thread.id))) {
      lastActive.set(thread.id, Date.now());
      // A held message that was sent another way, or deleted, never used its release.
      if (gate.get(thread.id) === "done") gate.delete(thread.id);
      // A new turn after our compaction: the "Compacted" pill has done its job.
      await serial(async () => {
        const next = markReturned(await readLog(), thread.id, Date.now());
        if (next === null) return;
        await kv.set(LOG_KEY, next);
        returnUsage.returned(thread.id);
      });
    }
    changed(thread.id);
  });

  bb.events.on("thread.idle", async ({ thread }) => {
    const id = thread.id;
    const run = running.get(id) ?? (await retriedRun(id));
    running.delete(id);
    failed.delete(id);
    if (gate.get(id) === "compacting") gate.set(id, "done");
    if (providerOf(thread.providerId) === null) return;
    const now = Date.now();
    const previous = await serial(async () => {
      const idle = await readIdle();
      const before = idle[id];
      idle[id] = { at: now, providerId: thread.providerId, ...(run === undefined ? {} : { compacted: true }) };
      for (const [key, value] of Object.entries(idle)) {
        if (now - value.at > IDLE_RETENTION_MS) delete idle[key];
      }
      await kv.set(IDLE_KEY, idle);
      return before;
    });
    if (run !== undefined) {
      // Release a held message first; logging waits for BB's settled size.
      changed(id);
      await bb.experimental_hooks.recheck("message.dispatch");
      void finishCompaction(id, run).catch((error) =>
        bb.log.warn(`could not log compaction of ${id}: ${String(error)}`),
      );
      return;
    }
    await returnUsage.record(id, true);
    // After a compaction the next request has a new prefix and misses the cache
    // whatever the lifetime, so it says nothing about how long the cache lives.
    if (providerOf(thread.providerId) === "codex" && previous !== undefined && !previous.compacted) {
      await recordCodexObservation(id, previous.at);
    }
    await armWarm(id, thread.providerId, now, await settings.get());
    changed(id);
  });

  // A compaction that fails ends in an error, not idle: release any held
  // message and clear the "Compacting" state.
  bb.events.on("thread.failed", async ({ thread }) => {
    const run = running.get(thread.id);
    running.delete(thread.id);
    if (gate.get(thread.id) === "compacting") gate.set(thread.id, "done");
    if (run === undefined) return;
    failed.set(thread.id, { ...run, failedAt: Date.now() });
    bb.log.warn(`compaction of ${thread.id} failed`);
    changed(thread.id);
    await bb.experimental_hooks.recheck("message.dispatch");
  });

  /** A failed compaction of ours that BB's retry finished, judged when the thread next goes idle. */
  async function retriedRun(threadId: string): Promise<Running | undefined> {
    const run = failed.get(threadId);
    if (run === undefined) return undefined;
    const compactedAt = await lastCompactedAt(bb, threadId).catch(() => null);
    if (compactedAt === null || compactedAt < run.startedAt) return undefined;
    bb.log.info(`compaction of ${threadId} finished on retry`);
    return run;
  }

  // Remember a provider's rate limit from any failed turn, so warm timers on
  // its other threads wait for the reset instead of failing the same way.
  bb.events.on("turn.failed", async ({ threadId, errorInfo, rateLimits }) => {
    const rejected = errorInfo?.category === "rate-limit";
    if (!rejected && rateLimits?.status !== "blocked") return;
    try {
      const providerId = rateLimits?.providerId ?? (await bb.sdk.threads.get({ threadId })).providerId;
      limits.set(providerId, { state: rateLimits, rejected, at: Date.now() });
    } catch (error) {
      bb.log.warn(`could not read the rate limit of ${threadId}: ${String(error)}`);
    }
  });

  // An archived or deleted thread is not compacted in the background: drop its
  // timer, any pending retry and its idle record, so neither a timer nor a
  // later re-arm asks BB about it. A deleted thread answers 404 from then on.
  async function forget(id: string) {
    cancelWarm(id);
    failed.delete(id);
    returnUsage.forget(id);
    await serial(async () => {
      const idle = await readIdle();
      if (!(id in idle)) return;
      delete idle[id];
      await kv.set(IDLE_KEY, idle);
    });
  }

  bb.events.on("thread.archived", ({ thread }) => forget(thread.id));

  bb.events.on("thread.deleted", async ({ thread }) => {
    running.delete(thread.id);
    gate.delete(thread.id);
    lastActive.delete(thread.id);
    await forget(thread.id);
  });

  // BB reports the context size a moment after a turn ends. Refresh the pill
  // when an idle thread gets such a late update. While a return turn runs,
  // catch the usage of its first request before later requests replace it.
  bb.events.on("experimental_thread.events", async ({ thread }) => {
    if (providerOf(thread.providerId) === null) return;
    if (thread.status === "idle") changed(thread.id);
    else await returnUsage.record(thread.id, false);
  });

  async function statusOf(threadId: string): Promise<ThreadStatus> {
    const s = await settings.get();
    const thread = await bb.sdk.threads.get({ threadId });
    const run = running.get(threadId);
    const awaiting = awaitingReturn(await readLog(), threadId);
    const loaded =
      run === undefined && awaiting === null
        ? await loadFacts(bb, threadId, thread.providerId, s, await learnedTtl())
        : null;
    const status = threadStatus({
      settings: s,
      idle: thread.status === "idle",
      compactingTokens: run?.tokensBefore ?? null,
      awaiting,
      facts: loaded?.facts ?? null,
      builtinOffer: loaded?.builtinOffer ?? false,
      now: Date.now(),
    });
    // The warm timer skips a thread on a sidebar shelf; do not promise it.
    if (status.state === "scheduled" && (await inbox.warmSkipReason(threadId)) !== null) return { state: "none" };
    return status;
  }

  bb.rpc.register(rpcContract, {
    thread_status: ({ threadId }) => statusOf(threadId),
    compact_now: async ({ threadId }) => {
      try {
        if (running.has(threadId)) return { ok: true, message: null };
        const s = await settings.get();
        const thread = await bb.sdk.threads.get({ threadId });
        const loaded = await loadFacts(bb, threadId, thread.providerId, s, await learnedTtl());
        if (loaded === null) {
          return { ok: false, message: "This thread's provider or context size is not known yet." };
        }
        await startCompaction(threadId, "manual", loaded.facts.provider, loaded.facts.usedTokens);
        return { ok: true, message: null };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },
    get_settings: () => settings.get(),
    update_settings: async (patch) => {
      const next = await settings.update(patch);
      bb.realtime.publish(SETTINGS_CHANGED, {});
      await rearmAll();
      changed();
      return next;
    },
    stats: async () => ({
      ...stats(await readLog(), Date.now()),
      codexTtl: summarize(await readObservations()),
    }),
  });

  // Re-arm warm timers for threads that went idle before a reload. Events are
  // not replayed while the plugin is unloaded.
  void rearmAll();

  bb.onDispose(() => {
    for (const timer of warmTimers.values()) clearTimeout(timer);
    warmTimers.clear();
  });
}
