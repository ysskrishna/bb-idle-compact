// Shelf providers are the known sidebars plus any plugin that publishes a
// discoverable listLifecycle with the shared row shape. An optional sidebar can
// be absent. If one in use cannot answer, skip the warm turn rather than risk
// waking a thread the user filed.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { filedInInbox, type InboxRow } from "./inbox.js";

/** Known shelf plugins, checked even when they do not publish their method for discovery. */
const KNOWN_SIDEBARS = ["bb-thread-inbox", "bb-sidebar"];
const METHOD = "listLifecycle";
/** Row fields a discovered provider's published output must declare to share the shelf contract. */
const ROW_FIELDS = ["threadId", "settledAt", "snoozedUntil"];
const RPC_TIMEOUT_MS = 5_000;
/** Deeper trees than this are not walked; BB nests delegated threads a few levels at most. */
const MAX_DEPTH = 20;
/** Plugin states in which a sidebar should answer soon. Others will not answer until the user acts. */
const ANSWERING = new Set(["starting", "running", "degraded"]);

const lifecycleSchema = z
  .object({
    rows: z.array(
      z
        .object({
          threadId: z.string(),
          settledAt: z.number().nullable(),
          settledOverride: z.enum(["active", "settled"]).nullable().optional(),
          parkedAt: z.number().nullable().optional(),
          snoozedUntil: z.number().nullable(),
          snoozedAt: z.number().nullable().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

type Json = { [key: string]: unknown };
const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key) ? (value as Json)[key] : undefined;

/** Follows local `#/...` references (BB only publishes local ones), a few hops at most. */
function resolve(root: unknown, node: unknown): unknown {
  for (let hop = 0; hop < 5; hop++) {
    const ref = field(node, "$ref");
    if (typeof ref !== "string" || !ref.startsWith("#")) return node;
    node = ref
      .slice(1)
      .split("/")
      .filter(Boolean)
      .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
      .reduce(field, root);
  }
  return undefined;
}

/** Whether a published JSON Schema output describes `{ rows: [{ threadId, settledAt, snoozedUntil, ... }] }`. */
function sharesRowContract(outputSchema: unknown) {
  const at = (node: unknown, key: string) => resolve(outputSchema, field(resolve(outputSchema, node), key));
  const row = at(at(at(at(outputSchema, "properties"), "rows"), "items"), "properties");
  return ROW_FIELDS.every((key) => field(row, key) !== undefined);
}

export function createInboxReader(bb: BbPluginApi) {
  // The pill asks on every refresh; say each thing once per load.
  const reported = new Set<string>();
  function reportOnce(pluginId: string, level: "info" | "warn", message: string) {
    const key = `${pluginId}:${level}`;
    if (reported.has(key)) return;
    reported.add(key);
    bb.log[level](`${pluginId} ${message}`);
  }

  async function readRows(pluginId: string, listPlugins: typeof bb.sdk.plugins.list) {
    try {
      const { rows } = await bb.sdk.plugins.callRpc({
        pluginId,
        method: METHOD,
        input: {},
        outputSchema: lifecycleSchema,
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      });
      return new Map(rows.map((row) => [row.threadId, row]));
    } catch (error) {
      const status = await listPlugins().catch(() => null);
      if (
        status &&
        !status.plugins.some((plugin) => plugin.id === pluginId && plugin.enabled && ANSWERING.has(plugin.status))
      ) {
        reportOnce(pluginId, "info", "is not running; background compaction does not check its shelves");
        return new Map<string, InboxRow>();
      }
      reportOnce(pluginId, "warn", `shelves unavailable, skipping background compaction: ${String(error)}`);
      return null;
    }
  }

  /** The known sidebars plus any plugin publishing the shelf method with the shared row contract. */
  async function shelfProviders() {
    try {
      const methods = await bb.sdk.plugins.experimental_discoverRpc({
        method: METHOD,
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      });
      const discovered = methods
        .filter((entry) => entry.method === METHOD && sharesRowContract(entry.outputSchema))
        .map((entry) => entry.pluginId);
      return [...new Set([...KNOWN_SIDEBARS, ...discovered])];
    } catch (error) {
      reportOnce("rpc-discovery", "info", `unavailable; checking known sidebars only: ${String(error)}`);
      return KNOWN_SIDEBARS;
    }
  }

  return {
    /** A child turn wakes its filed ancestors, so check the same path before starting one. */
    async warmSkipReason(threadId: string) {
      let inventory: ReturnType<typeof bb.sdk.plugins.list> | undefined;
      const listPlugins = () => (inventory ??= bb.sdk.plugins.list());
      const providers = await shelfProviders();
      const shelves = await Promise.all(providers.map((pluginId) => readRows(pluginId, listPlugins)));
      if (shelves.includes(null)) return "sidebar shelves unavailable";
      if (shelves.every((rows) => !rows?.size)) return null;
      const now = Date.now();
      const seen = new Set<string>();
      let id: string | null = threadId;
      while (id !== null && !seen.has(id) && seen.size < MAX_DEPTH) {
        seen.add(id);
        let thread: Awaited<ReturnType<typeof bb.sdk.threads.get>>;
        try {
          thread = await bb.sdk.threads.get({ threadId: id });
        } catch {
          // The sidebars also stop at an ancestor they cannot load.
          return null;
        }
        // The sidebars stop waking at an archived or deleted ancestor.
        if (id !== threadId && (thread.archivedAt !== null || thread.deletedAt !== null)) return null;
        if (shelves.some((rows) => filedInInbox(rows?.get(thread.id), thread.latestAttentionAt, now))) {
          return "filed in a sidebar shelf";
        }
        id = thread.parentThreadId;
      }
      return null;
    },
  };
}
