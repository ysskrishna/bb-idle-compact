import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "./server.js";

const MIN = 60_000;

interface Row {
  type: string;
  createdAt: number;
  data?: unknown;
}

/** The JSON Schema a shelf plugin publishes for `listLifecycle`. */
const SHELF_OUTPUT = {
  type: "object",
  properties: {
    rows: {
      type: "array",
      items: {
        type: "object",
        properties: { threadId: { type: "string" }, settledAt: {}, snoozedUntil: {}, settledOverride: {} },
      },
    },
  },
};

/** Just enough of BB for the server: storage, events, RPC, and one Codex thread. */
function fakeBb() {
  const kv = new Map<string, unknown>();
  const handlers = new Map<string, (payload: unknown) => unknown>();
  const rpc: Record<string, (input: unknown) => Promise<unknown>> = {};
  const hooks = new Map<string, (ctx: unknown) => Promise<unknown>>();
  const rechecks: string[] = [];
  const warnings: string[] = [];
  const thread = {
    status: "idle",
    archivedAt: null as number | null,
    /** BB answers 404 for a deleted thread. */
    deleted: false,
    /** Delay for event reads, to make concurrent work overlap. */
    listDelayMs: 0,
    /** Runs during an event read, to change things while the server awaits it. */
    onList: null as ((types: string[]) => Promise<void>) | null,
    usage: null as { usedTokens: number; modelContextWindow: number } | null,
    rows: [] as Row[],
    compacted: [] as string[],
    /** Every compaction request, including ones BB would reject. */
    attempts: 0,
    parentThreadId: null as string | null,
    latestAttentionAt: 0,
  };
  /** Threads above t1, by ID. */
  const ancestors = new Map<
    string,
    { parentThreadId: string | null; archivedAt: number | null; latestAttentionAt: number }
  >();
  /** A sidebar plugin's shelf rows, and whether it is installed and answering. */
  const sidebar = (state: "ok" | "missing" | "disabled" | "unreachable" | "broken") => ({
    rows: [] as Record<string, unknown>[],
    state,
  });
  const inbox = sidebar("ok");
  const bbSidebar = sidebar("missing");
  /** A third shelf plugin, found only through RPC discovery. */
  const thirdShelf = sidebar("missing");
  const sidebars: Record<string, ReturnType<typeof sidebar>> = {
    "bb-thread-inbox": inbox,
    "bb-sidebar": bbSidebar,
    "third-shelf": thirdShelf,
  };
  /** Methods plugins publish for discovery, and whether BB's discovery fails. */
  const discovery = {
    fails: false,
    published: [{ pluginId: "third-shelf", method: "listLifecycle", outputSchema: SHELF_OUTPUT }] as Array<{
      pluginId: string;
      method: string;
      outputSchema: unknown;
    }>,
  };
  /** Whether BB's plugin list fails, so the reader cannot tell which sidebars are in use. */
  const pluginList = { fails: false };
  const bb = {
    storage: {
      kv: {
        get: async (key: string) => structuredClone(kv.get(key)),
        set: async (key: string, value: unknown) => {
          kv.set(key, structuredClone(value));
        },
      },
    },
    realtime: { publish: () => {} },
    log: { info: () => {}, warn: (message: string) => warnings.push(message) },
    experimental_hooks: {
      on: (name: string, fn: (ctx: unknown) => Promise<unknown>) => hooks.set(name, fn),
      recheck: async (name: string) => {
        rechecks.push(name);
      },
    },
    events: { on: (name: string, fn: (payload: unknown) => unknown) => handlers.set(name, fn) },
    rpc: { register: (_contract: unknown, fns: typeof rpc) => Object.assign(rpc, fns) },
    onDispose: () => {},
    sdk: {
      plugins: {
        callRpc: async ({
          pluginId,
          method,
          outputSchema,
        }: {
          pluginId: string;
          method: string;
          outputSchema: { parse: (value: unknown) => unknown };
        }) => {
          const target = sidebars[pluginId];
          if (target === undefined || method !== "listLifecycle" || target.state !== "ok") {
            throw new Error(
              target?.state === "unreachable" ? "HTTP 503: plugin not ready" : "HTTP 404: plugin not found",
            );
          }
          return outputSchema.parse({ rows: target.rows });
        },
        experimental_discoverRpc: async ({ method }: { method: string }) => {
          if (discovery.fails) throw new Error("HTTP 404: not found");
          return discovery.published.filter(
            (entry) => entry.method === method && sidebars[entry.pluginId]?.state !== "missing",
          );
        },
        list: async () => {
          if (pluginList.fails) throw new Error("HTTP 500: plugin list failed");
          return {
            plugins: Object.entries(sidebars)
              .filter(([, target]) => target.state !== "missing")
              .map(([id, target]) => ({
                id,
                enabled: target.state !== "disabled",
                status:
                  target.state === "broken" ? "incompatible" : target.state === "disabled" ? "stopped" : "running",
              })),
          };
        },
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const ancestor = ancestors.get(threadId);
          if (ancestor !== undefined) return { id: threadId, status: "idle", deletedAt: null, ...ancestor };
          if (threadId !== "t1" || thread.deleted) throw new Error("HTTP 404: Thread not found");
          return {
            id: threadId,
            status: thread.status,
            archivedAt: thread.archivedAt,
            deletedAt: null,
            providerId: "codex",
            parentThreadId: thread.parentThreadId,
            latestAttentionAt: thread.latestAttentionAt,
          };
        },
        context: async () => ({ usage: thread.usage }),
        compact: async ({ threadId }: { threadId: string }) => {
          thread.attempts++;
          // BB only compacts an idle thread.
          if (thread.status !== "idle") throw new Error("HTTP 409: thread is not idle");
          thread.compacted.push(threadId);
          thread.status = "active";
        },
        events: {
          list: async ({ types }: { types: string[] }) => {
            if (thread.listDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, thread.listDelayMs));
            await thread.onList?.(types);
            return thread.rows.filter((row) => types.includes(row.type)).sort((a, b) => b.createdAt - a.createdAt);
          },
        },
      },
    },
  } as unknown as BbPluginApi;
  const emit = async (name: string) => {
    await handlers.get(name)?.({ thread: { id: "t1", providerId: "codex", status: thread.status }, error: null });
  };
  const send = () =>
    hooks.get("message.dispatch")?.({
      initiator: "user",
      attempt: "start-turn",
      thread: { id: "t1", status: thread.status, providerId: "codex" },
    });
  return {
    bb,
    rpc,
    thread,
    ancestors,
    inbox,
    bbSidebar,
    thirdShelf,
    discovery,
    pluginList,
    handlers,
    emit,
    send,
    rechecks,
    warnings,
    kv,
  };
}

describe("server", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("compacts before expiry even when BB reports the context size after the thread goes idle", async () => {
    vi.useFakeTimers({ now: 0 });
    const { bb, thread, emit } = fakeBb();
    await plugin(bb);
    thread.rows.push({ type: "turn/completed", createdAt: 0 });
    // At the idle moment BB has not reported the new context size yet.
    await emit("thread.idle");
    thread.usage = { usedTokens: 200_000, modelContextWindow: 475_000 };
    await vi.advanceTimersByTimeAsync(25 * MIN - 1_000);
    expect(thread.compacted).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(thread.compacted).toEqual(["t1"]);
  });

  it("logs a compaction once BB reports the smaller size", async () => {
    vi.useFakeTimers({ now: 0 });
    const { bb, rpc, thread, emit } = fakeBb();
    await plugin(bb);
    thread.rows.push({ type: "turn/completed", createdAt: 0 });
    thread.usage = { usedTokens: 200_000, modelContextWindow: 475_000 };
    await vi.advanceTimersByTimeAsync(MIN);
    expect(await rpc.compact_now?.({ threadId: "t1" })).toEqual({ ok: true, message: null });
    await emit("thread.active");
    // The compaction turn ends before BB knows the new size.
    thread.status = "idle";
    thread.usage = null;
    thread.rows.push({ type: "thread/compacted", createdAt: Date.now() });
    await emit("thread.idle");
    await vi.advanceTimersByTimeAsync(2_000);
    thread.usage = { usedTokens: 30_000, modelContextWindow: 475_000 };
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await rpc.thread_status?.({ threadId: "t1" })).toMatchObject({
      state: "compacted",
      tokensBefore: 200_000,
      tokensAfter: 30_000,
    });
    expect(await rpc.stats?.({})).toMatchObject({ compactions: 1, manual: 1 });
  });

  it("releases a held message when the compaction fails", async () => {
    vi.useFakeTimers({ now: 0 });
    const { bb, rpc, thread, emit, send, rechecks } = fakeBb();
    await plugin(bb);
    thread.rows.push({ type: "turn/completed", createdAt: 0 });
    thread.usage = { usedTokens: 200_000, modelContextWindow: 475_000 };
    await vi.advanceTimersByTimeAsync(31 * MIN);
    expect(await send()).toMatchObject({ action: "wait" });
    await vi.advanceTimersByTimeAsync(10);
    expect(thread.compacted).toEqual(["t1"]);
    thread.status = "error";
    await emit("thread.failed");
    expect(rechecks).toContain("message.dispatch");
    expect(await send()).toEqual({ action: "proceed" });
    expect(await rpc.thread_status?.({ threadId: "t1" })).toEqual({ state: "none" });
  });

  it("keeps one warm timer when arming overlaps", async () => {
    vi.useFakeTimers({ now: 0 });
    const { bb, rpc, thread, emit } = fakeBb();
    await plugin(bb);
    thread.rows.push({ type: "turn/completed", createdAt: 0 });
    thread.usage = { usedTokens: 200_000, modelContextWindow: 475_000 };
    await emit("thread.idle");
    // Two settings saves re-arm every idle thread at the same time.
    thread.listDelayMs = 50;
    const saves = Promise.all([rpc.update_settings?.({ threshold: 20 }), rpc.update_settings?.({ threshold: 20 })]);
    await vi.advanceTimersByTimeAsync(1_000);
    await saves;
    // One pending timer: the warm compaction. A leaked second timer would race it.
    expect(vi.getTimerCount()).toBe(1);
    thread.listDelayMs = 0;
    await vi.advanceTimersByTimeAsync(25 * MIN + 1_000);
    expect(thread.attempts).toBe(1);
    expect(await rpc.thread_status?.({ threadId: "t1" })).toMatchObject({ state: "compacting" });
  });

  it("does not compact an archived thread", async () => {
    vi.useFakeTimers({ now: 0 });
    const { bb, thread, emit } = fakeBb();
    await plugin(bb);
    thread.rows.push({ type: "turn/completed", createdAt: 0 });
    thread.usage = { usedTokens: 200_000, modelContextWindow: 475_000 };
    await emit("thread.idle");
    thread.archivedAt = MIN;
    await vi.advanceTimersByTimeAsync(26 * MIN);
    expect(thread.compacted).toEqual([]);
  });

  it("forgets a deleted thread instead of failing its warm compaction", async () => {
    vi.useFakeTimers({ now: 0 });
    const { bb, rpc, thread, emit, warnings, kv } = fakeBb();
    await plugin(bb);
    thread.rows.push({ type: "turn/completed", createdAt: 0 });
    thread.usage = { usedTokens: 200_000, modelContextWindow: 475_000 };
    await emit("thread.idle");
    expect(vi.getTimerCount()).toBe(1);
    thread.deleted = true;
    await emit("thread.deleted");
    expect(vi.getTimerCount()).toBe(0);
    expect(kv.get("idle")).toEqual({});
    // A settings save re-arms every idle thread; the deleted one stays forgotten.
    await rpc.update_settings?.({ threshold: 20 });
    await vi.advanceTimersByTimeAsync(26 * MIN);
    expect(thread.attempts).toBe(0);
    expect(warnings).toEqual([]);
  });

  describe("provider rate limits", () => {
    /** A large Codex thread goes idle at 0; its cache expires at 30 minutes, warm compaction is due at 25. */
    async function idleThread() {
      vi.useFakeTimers({ now: 0 });
      const fake = fakeBb();
      await plugin(fake.bb);
      fake.thread.rows.push({ type: "turn/completed", createdAt: 0 });
      fake.thread.usage = { usedTokens: 200_000, modelContextWindow: 475_000 };
      await fake.emit("thread.idle");
      return { ...fake, info: vi.spyOn(fake.bb.log, "info") };
    }

    it("waits for the reset when the provider is rate limited", async () => {
      const { thread, info } = await idleThread();
      const blocked = { status: "blocked", windows: [{ status: "blocked", resetsAtMs: 27 * MIN }] };
      thread.rows.push({ type: "provider/rateLimits/updated", createdAt: 0, data: { rateLimits: blocked } });
      await vi.advanceTimersByTimeAsync(26 * MIN);
      expect(thread.attempts).toBe(0);
      expect(info).toHaveBeenCalledWith(expect.stringContaining("rescheduling warm compaction of t1"));
      await vi.advanceTimersByTimeAsync(2 * MIN);
      expect(thread.compacted).toEqual(["t1"]);
    });

    it.each(["thread.archived", "thread.deleted"])(
      "leaves no timer when the thread is %s during the rate-limit read",
      async (event) => {
        const { thread, emit } = await idleThread();
        const blocked = { status: "blocked", windows: [{ status: "blocked", resetsAtMs: 27 * MIN }] };
        thread.rows.push({ type: "provider/rateLimits/updated", createdAt: 0, data: { rateLimits: blocked } });
        thread.onList = async (types) => {
          if (!types.includes("provider/rateLimits/updated")) return;
          thread.onList = null;
          thread.archivedAt = Date.now();
          await emit(event);
        };
        await vi.advanceTimersByTimeAsync(26 * MIN);
        expect(thread.onList).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it("skips warm compaction when another thread's limit outlasts the cache", async () => {
      const { thread, handlers, info } = await idleThread();
      const rateLimits = {
        providerId: "codex",
        status: "blocked",
        windows: [{ status: "blocked", resetsAtMs: 90 * MIN }],
      };
      await handlers.get("turn.failed")?.({ threadId: "t2", errorInfo: { category: "rate-limit" }, rateLimits });
      await vi.advanceTimersByTimeAsync(31 * MIN);
      expect(thread.attempts).toBe(0);
      expect(info).toHaveBeenCalledWith(expect.stringContaining("skipping warm compaction of t1"));
    });
  });

  it("logs a compaction that BB's retry finishes after ours failed", async () => {
    vi.useFakeTimers({ now: 0 });
    const { bb, rpc, thread, emit, warnings } = fakeBb();
    await plugin(bb);
    thread.rows.push({ type: "turn/completed", createdAt: 0 });
    thread.usage = { usedTokens: 200_000, modelContextWindow: 475_000 };
    await vi.advanceTimersByTimeAsync(MIN);
    await rpc.compact_now?.({ threadId: "t1" });
    await emit("thread.active");
    thread.status = "error";
    await emit("thread.failed");
    expect(warnings).toEqual(["compaction of t1 failed"]);
    // BB retries the failed turn later, and this time the context compacts.
    await vi.advanceTimersByTimeAsync(10 * MIN);
    thread.status = "active";
    await emit("thread.active");
    thread.rows.push({ type: "thread/compacted", createdAt: Date.now() });
    thread.usage = { usedTokens: 30_000, modelContextWindow: 475_000 };
    thread.status = "idle";
    await emit("thread.idle");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await rpc.stats?.({})).toMatchObject({ compactions: 1, manual: 1 });
    // The retry is not a return to the compacted thread.
    expect(await rpc.thread_status?.({ threadId: "t1" })).toMatchObject({ state: "compacted", tokensAfter: 30_000 });
  });

  describe("sidebar shelves", () => {
    const SETTLED = { threadId: "t1", settledAt: 1, settledOverride: null, snoozedUntil: null, snoozedAt: null };
    type Fake = ReturnType<typeof fakeBb>;

    /** A large Codex thread goes idle at 0; its warm compaction is due at 25 minutes. */
    async function idleThread(setup: (fake: Fake) => void) {
      // Restart the clock: some tests idle more than one thread.
      vi.useRealTimers();
      vi.useFakeTimers({ now: 0 });
      const fake = fakeBb();
      setup(fake);
      await plugin(fake.bb);
      fake.thread.rows.push({ type: "turn/completed", createdAt: 0 });
      fake.thread.usage = { usedTokens: 200_000, modelContextWindow: 475_000 };
      await fake.emit("thread.idle");
      return fake;
    }
    async function warmIdle(setup: (fake: Fake) => void) {
      const fake = await idleThread(setup);
      await vi.advanceTimersByTimeAsync(26 * MIN);
      return fake;
    }
    const withRows =
      (...rows: Record<string, unknown>[]) =>
      (fake: Fake) => {
        fake.inbox.rows = rows;
      };

    it("does not compact a settled thread in the background", async () => {
      const { thread } = await warmIdle(withRows(SETTLED));
      expect(thread.attempts).toBe(0);
    });

    it("does not compact a parked or snoozed thread in the background", async () => {
      const parked = await warmIdle(withRows({ ...SETTLED, settledAt: null, parkedAt: 1 }));
      expect(parked.thread.attempts).toBe(0);
      const snoozed = await warmIdle(withRows({ ...SETTLED, settledAt: null, snoozedUntil: 60 * MIN, snoozedAt: 1 }));
      expect(snoozed.thread.attempts).toBe(0);
    });

    it("does not compact a child of a filed thread, which would wake its parent", async () => {
      const { thread } = await warmIdle((fake) => {
        fake.thread.parentThreadId = "child-of-root";
        fake.ancestors.set("child-of-root", { parentThreadId: "root", archivedAt: null, latestAttentionAt: 0 });
        fake.ancestors.set("root", { parentThreadId: null, archivedAt: null, latestAttentionAt: 0 });
        fake.inbox.rows = [{ ...SETTLED, threadId: "root", settledAt: null, parkedAt: 1 }];
      });
      expect(thread.attempts).toBe(0);
    });

    it("compacts a thread Thread Inbox shows as Active", async () => {
      const cases: Array<(fake: Fake) => void> = [
        withRows(),
        withRows({ ...SETTLED, threadId: "other" }),
        withRows({ ...SETTLED, settledAt: null, settledOverride: "active" }),
        // The snooze ran out, or newer attention woke or un-settled the thread.
        withRows({ ...SETTLED, settledAt: null, snoozedUntil: 10 * MIN, snoozedAt: 1 }),
        (fake) => {
          fake.inbox.rows = [{ ...SETTLED, settledAt: null, snoozedUntil: 60 * MIN, snoozedAt: 1 }];
          fake.thread.latestAttentionAt = 2;
        },
        (fake) => {
          fake.inbox.rows = [SETTLED];
          fake.thread.latestAttentionAt = 2;
        },
        // Thread Inbox stops waking at an archived ancestor.
        (fake) => {
          fake.thread.parentThreadId = "root";
          fake.ancestors.set("root", { parentThreadId: null, archivedAt: 1, latestAttentionAt: 0 });
          fake.inbox.rows = [{ ...SETTLED, threadId: "root" }];
        },
      ];
      for (const setup of cases) {
        const { thread } = await warmIdle(setup);
        expect(thread.compacted).toEqual(["t1"]);
      }
    });

    it("compacts as before without a working sidebar", async () => {
      for (const state of ["missing", "broken"] as const) {
        const { thread } = await warmIdle((fake) => {
          fake.inbox.state = state;
          fake.bbSidebar.state = state;
        });
        expect(thread.compacted).toEqual(["t1"]);
      }
    });

    it.each(["inbox", "bbSidebar"] as const)(
      "skips warm compaction when %s is enabled but cannot answer",
      async (sidebar) => {
        const { thread } = await warmIdle((fake) => {
          fake[sidebar].state = "unreachable";
        });
        expect(thread.attempts).toBe(0);
      },
    );

    it("hides the scheduled pill and skips warm compaction for a child filed through its parent in BB Sidebar", async () => {
      const { thread, rpc } = await idleThread((fake) => {
        fake.inbox.state = "missing";
        fake.bbSidebar.state = "ok";
        fake.thread.parentThreadId = "root";
        fake.ancestors.set("root", { parentThreadId: null, archivedAt: null, latestAttentionAt: 0 });
        fake.bbSidebar.rows = [{ ...SETTLED, threadId: "root" }];
      });
      expect(await rpc.thread_status?.({ threadId: "t1" })).toEqual({ state: "none" });
      await vi.advanceTimersByTimeAsync(26 * MIN);
      expect(thread.attempts).toBe(0);
    });

    it.each(["inbox", "bbSidebar"] as const)(
      "respects a filing in %s when the other sidebar kept the same thread Active",
      async (filed) => {
        const { thread } = await warmIdle((fake) => {
          fake.bbSidebar.state = "ok";
          const active = { ...SETTLED, settledAt: null, settledOverride: "active" };
          fake.inbox.rows = [filed === "inbox" ? SETTLED : active];
          fake.bbSidebar.rows = [filed === "bbSidebar" ? SETTLED : active];
        });
        expect(thread.attempts).toBe(0);
      },
    );

    it("checks missing sidebars once per refresh, reports each once per load and skips ancestor reads", async () => {
      const { bb, rpc } = await idleThread((fake) => {
        fake.inbox.state = "missing";
        fake.thread.parentThreadId = "root";
      });
      const get = vi.spyOn(bb.sdk.threads, "get");
      const list = vi.spyOn(bb.sdk.plugins, "list");
      const info = vi.spyOn(bb.log, "info");
      for (let refresh = 0; refresh < 2; refresh++) {
        expect(await rpc.thread_status?.({ threadId: "t1" })).toMatchObject({ state: "scheduled" });
      }
      expect(get).not.toHaveBeenCalledWith({ threadId: "root" });
      expect(list).toHaveBeenCalledTimes(2);
      expect(info.mock.calls.map(([message]) => message).sort()).toEqual([
        expect.stringContaining("bb-sidebar is not running"),
        expect.stringContaining("bb-thread-inbox is not running"),
      ]);
    });

    it("compacts as before when a sidebar is installed but disabled", async () => {
      for (const sidebar of ["inbox", "bbSidebar"] as const) {
        const { thread } = await warmIdle((fake) => {
          fake[sidebar].state = "disabled";
        });
        expect(thread.compacted).toEqual(["t1"]);
      }
    });

    it("skips warm compaction when a sidebar fails and BB cannot list plugins", async () => {
      const { thread } = await warmIdle((fake) => {
        fake.inbox.state = "missing";
        fake.pluginList.fails = true;
      });
      expect(thread.attempts).toBe(0);
    });

    it("skips warm compaction when a running sidebar returns rows of the wrong shape", async () => {
      for (const sidebar of ["inbox", "bbSidebar"] as const) {
        const { thread } = await warmIdle((fake) => {
          fake.bbSidebar.state = "ok";
          fake[sidebar].rows = [{ threadId: "t1", settledAt: "yesterday", snoozedUntil: null }];
        });
        expect(thread.attempts).toBe(0);
      }
    });

    it("treats thread IDs named like object prototype keys as ordinary threads", async () => {
      const underParent = (parentId: string, filed: string[]) => (fake: Fake) => {
        fake.bbSidebar.state = "ok";
        fake.bbSidebar.rows = filed.map((threadId) => ({ ...SETTLED, threadId }));
        fake.thread.parentThreadId = parentId;
        fake.ancestors.set(parentId, { parentThreadId: null, archivedAt: null, latestAttentionAt: 0 });
      };
      const unrelated = await warmIdle(underParent("hasOwnProperty", ["__proto__", "constructor", "toString"]));
      expect(unrelated.thread.compacted).toEqual(["t1"]);
      expect(({} as Record<string, unknown>).settledAt).toBeUndefined();
      const filed = await warmIdle(underParent("__proto__", ["__proto__"]));
      expect(filed.thread.attempts).toBe(0);
    });

    it("stops walking a thread tree whose parents form a loop", async () => {
      const { bb, thread } = await idleThread((fake) => {
        fake.bbSidebar.state = "ok";
        fake.bbSidebar.rows = [{ ...SETTLED, threadId: "other" }];
        fake.thread.parentThreadId = "a";
        fake.ancestors.set("a", { parentThreadId: "b", archivedAt: null, latestAttentionAt: 0 });
        fake.ancestors.set("b", { parentThreadId: "a", archivedAt: null, latestAttentionAt: 0 });
      });
      const get = vi.spyOn(bb.sdk.threads, "get");
      await vi.advanceTimersByTimeAsync(26 * MIN);
      expect(thread.compacted).toEqual(["t1"]);
      expect(get.mock.calls.filter(([{ threadId }]) => threadId === "a" || threadId === "b")).toHaveLength(2);
    });

    it("skips a thread parked or snoozed in BB Sidebar alone, and compacts one both sidebars show as Active", async () => {
      const bbSidebarOnly = (row: Record<string, unknown>) => (fake: Fake) => {
        fake.inbox.state = "missing";
        fake.bbSidebar.state = "ok";
        fake.bbSidebar.rows = [row];
      };
      const parked = await warmIdle(bbSidebarOnly({ ...SETTLED, settledAt: null, parkedAt: 1 }));
      expect(parked.thread.attempts).toBe(0);
      const snoozed = await warmIdle(
        bbSidebarOnly({ ...SETTLED, settledAt: null, snoozedUntil: 60 * MIN, snoozedAt: 1 }),
      );
      expect(snoozed.thread.attempts).toBe(0);
      const active = await warmIdle((fake) => {
        fake.bbSidebar.state = "ok";
        fake.inbox.rows = [{ ...SETTLED, threadId: "other" }];
        fake.bbSidebar.rows = [{ ...SETTLED, settledAt: null, settledOverride: "active" }];
      });
      expect(active.thread.compacted).toEqual(["t1"]);
    });

    it("respects a filing in a discovered third shelf plugin, and skips when it cannot answer", async () => {
      const filed = await warmIdle((fake) => {
        fake.thirdShelf.state = "ok";
        fake.thirdShelf.rows = [SETTLED];
      });
      expect(filed.thread.attempts).toBe(0);
      const unreachable = await warmIdle((fake) => {
        fake.thirdShelf.state = "unreachable";
      });
      expect(unreachable.thread.attempts).toBe(0);
      // Rows described through a local reference share the contract too.
      const referenced = await warmIdle((fake) => {
        fake.thirdShelf.state = "ok";
        fake.thirdShelf.rows = [SETTLED];
        const row = SHELF_OUTPUT.properties.rows.items;
        fake.discovery.published = [
          {
            pluginId: "third-shelf",
            method: "listLifecycle",
            outputSchema: {
              type: "object",
              properties: { rows: { type: "array", items: { $ref: "#/$defs/row" } } },
              $defs: { row },
            },
          },
        ];
      });
      expect(referenced.thread.attempts).toBe(0);
    });

    it("ignores a disabled third shelf plugin and one whose published rows break the shelf contract", async () => {
      const disabled = await warmIdle((fake) => {
        fake.thirdShelf.state = "disabled";
      });
      expect(disabled.thread.compacted).toEqual(["t1"]);
      const { bb, thread } = await idleThread((fake) => {
        fake.thirdShelf.state = "ok";
        fake.thirdShelf.rows = [SETTLED];
        fake.discovery.published = [
          { pluginId: "third-shelf", method: "listLifecycle", outputSchema: { type: "object" } },
        ];
      });
      const call = vi.spyOn(bb.sdk.plugins, "callRpc");
      await vi.advanceTimersByTimeAsync(26 * MIN);
      expect(thread.compacted).toEqual(["t1"]);
      expect(call).not.toHaveBeenCalledWith(expect.objectContaining({ pluginId: "third-shelf" }));
    });

    it("still checks the known sidebars when BB cannot discover shelf plugins", async () => {
      const { thread } = await warmIdle((fake) => {
        fake.discovery.fails = true;
        fake.thirdShelf.state = "ok";
        fake.bbSidebar.state = "ok";
        fake.bbSidebar.rows = [SETTLED];
      });
      expect(thread.attempts).toBe(0);
      const unfiled = await warmIdle((fake) => {
        fake.discovery.fails = true;
        fake.bbSidebar.state = "ok";
        fake.bbSidebar.rows = [{ ...SETTLED, threadId: "other" }];
      });
      expect(unfiled.thread.compacted).toEqual(["t1"]);
    });

    it("does not promise a background compaction for a filed thread", async () => {
      const filed = await idleThread(withRows(SETTLED));
      await vi.advanceTimersByTimeAsync(MIN);
      expect(await filed.rpc.thread_status?.({ threadId: "t1" })).toEqual({ state: "none" });
      const active = await idleThread(withRows());
      await vi.advanceTimersByTimeAsync(MIN);
      expect(await active.rpc.thread_status?.({ threadId: "t1" })).toMatchObject({ state: "scheduled" });
    });

    it("still compacts a settled thread first when the user comes back after expiry", async () => {
      const { thread, send } = await warmIdle(withRows(SETTLED));
      expect(thread.attempts).toBe(0);
      await vi.advanceTimersByTimeAsync(5 * MIN);
      expect(await send()).toMatchObject({ action: "wait" });
      await vi.advanceTimersByTimeAsync(10);
      expect(thread.compacted).toEqual(["t1"]);
    });
  });

  describe("a turn after our compaction failed", () => {
    /** An earlier compaction awaits a return; a new manual one fails at 1 minute. */
    async function failedCompaction() {
      vi.useFakeTimers({ now: 0 });
      const fake = fakeBb();
      fake.kv.set("log", [
        {
          threadId: "t1",
          provider: "codex",
          kind: "warm",
          tokensBefore: 400_000,
          tokensAfter: 60_000,
          at: 0,
          returnedAt: null,
        },
      ]);
      await plugin(fake.bb);
      fake.thread.rows.push({ type: "turn/completed", createdAt: 0 });
      fake.thread.usage = { usedTokens: 200_000, modelContextWindow: 475_000 };
      await vi.advanceTimersByTimeAsync(MIN);
      await fake.rpc.compact_now?.({ threadId: "t1" });
      await fake.emit("thread.active");
      fake.thread.status = "error";
      await fake.emit("thread.failed");
      const returnedAt = () => (fake.kv.get("log") as { returnedAt: number | null }[])[0]?.returnedAt;
      return { ...fake, returnedAt };
    }

    it("records a return once BB's retry has failed too", async () => {
      const { thread, emit, returnedAt } = await failedCompaction();
      await vi.advanceTimersByTimeAsync(MIN);
      thread.status = "active";
      await emit("thread.active");
      expect(returnedAt()).toBeNull();
      thread.status = "error";
      await emit("thread.failed");
      await vi.advanceTimersByTimeAsync(MIN);
      thread.status = "active";
      await emit("thread.active");
      expect(returnedAt()).toBe(3 * MIN);
    });

    it("records a return when someone sends a message before any retry", async () => {
      const { thread, emit, returnedAt } = await failedCompaction();
      await vi.advanceTimersByTimeAsync(MIN);
      thread.rows.push({ type: "client/turn/requested", createdAt: Date.now(), data: { initiator: "user" } });
      thread.status = "active";
      await emit("thread.active");
      expect(returnedAt()).toBe(2 * MIN);
    });

    it("forgets the failed compaction when the thread is archived", async () => {
      const { rpc, thread, emit } = await failedCompaction();
      thread.archivedAt = Date.now();
      await emit("thread.archived");
      thread.status = "active";
      await emit("thread.active");
      // The user's own compaction later is not ours finished on retry.
      thread.rows.push({ type: "thread/compacted", createdAt: Date.now() });
      thread.usage = { usedTokens: 30_000, modelContextWindow: 475_000 };
      thread.status = "idle";
      await emit("thread.idle");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await rpc.stats?.({})).toMatchObject({ compactions: 1, manual: 0 });
    });
  });

  it("logs the first request of a multi-request return turn, caught before later requests replace it", async () => {
    vi.useFakeTimers({ now: 0 });
    const { bb, rpc, thread, emit, kv } = fakeBb();
    await plugin(bb);
    thread.usage = { usedTokens: 400_000, modelContextWindow: 475_000 };
    await rpc.compact_now?.({ threadId: "t1" });
    thread.rows.push({ type: "thread/compacted", createdAt: Date.now() });
    thread.usage = { usedTokens: 60_000, modelContextWindow: 475_000 };
    thread.status = "idle";
    await emit("thread.idle");
    await vi.advanceTimersByTimeAsync(40 * MIN);
    thread.status = "active";
    await emit("thread.active");
    // BB keeps only the latest usage report, so each request's replaces the last.
    const report = (inputTokens: number, cachedInputTokens: number) => {
      thread.rows = thread.rows.filter((r) => r.type !== "thread/tokenUsage/updated");
      thread.rows.push({
        type: "thread/tokenUsage/updated",
        createdAt: Date.now(),
        data: { tokenUsage: { last: { inputTokens, cachedInputTokens }, promptCacheTtlMs: null } },
      });
    };
    await vi.advanceTimersByTimeAsync(5_000);
    report(62_000, 1_000);
    await emit("experimental_thread.events");
    for (const [inputTokens, cachedInputTokens] of [
      [70_000, 65_000],
      [72_000, 66_000],
    ]) {
      await vi.advanceTimersByTimeAsync(5_000);
      thread.rows.push({ type: "item/completed", createdAt: Date.now(), data: { item: { type: "commandExecution" } } });
      await vi.advanceTimersByTimeAsync(5_000);
      report(inputTokens ?? 0, cachedInputTokens ?? 0);
      await emit("experimental_thread.events");
    }
    thread.status = "idle";
    await emit("thread.idle");
    expect((kv.get("log") as unknown[])[0]).toMatchObject({
      returnUncachedTokens: 61_000,
      returnCacheReadTokens: 1_000,
      returnCacheWriteTokens: 0,
    });
    expect(await rpc.stats?.({})).toMatchObject({ tokensNotReRead: 400_000 - 61_000 });
  });

  it("learns nothing about the cache lifetime from the first turn after a compaction", async () => {
    vi.useFakeTimers({ now: 0 });
    const { bb, rpc, thread, emit, kv } = fakeBb();
    await plugin(bb);
    thread.rows.push({ type: "turn/completed", createdAt: 0 });
    thread.usage = { usedTokens: 200_000, modelContextWindow: 475_000 };
    await rpc.compact_now?.({ threadId: "t1" });
    thread.status = "idle";
    thread.usage = { usedTokens: 30_000, modelContextWindow: 475_000 };
    await emit("thread.idle");
    await vi.advanceTimersByTimeAsync(40 * MIN);
    // The next turn re-reads the new, short context: a cache miss by design.
    thread.status = "active";
    await emit("thread.active");
    thread.rows.push({
      type: "thread/tokenUsage/updated",
      createdAt: Date.now(),
      data: { tokenUsage: { last: { inputTokens: 30_000, cachedInputTokens: 0 }, promptCacheTtlMs: null } },
    });
    thread.status = "idle";
    await emit("thread.idle");
    expect(kv.get("observations:codex")).toBeUndefined();
  });
});
