import {
  calculateContextTokens,
  convertToLlm,
  estimateTokens,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { checkpoint, inspect, parameters, prepare, view, type Action, type Frame } from "./editor.ts";
import { METER, ownership, withReceipts } from "./ownership.ts";
import { plan } from "./plan.ts";
import { registerRecall } from "./recall.ts";

type Request = {
  action: Action;
  session: string;
  leaf: string;
  issuer: string;
  chain: string[];
  signal?: AbortSignal;
};

// A script can catch an error and finish successfully. Require the exact nested
// call and every enclosing tool through the persisted outer result to succeed.
function completed(event: TurnEndEvent, ctx: ExtensionContext, request: Request) {
  const { chain, issuer, signal, session, leaf } = request;
  if (signal?.aborted || issuer !== event.messageEntryId || session !== ctx.sessionManager.getSessionId())
    return false;
  const outer = chain.at(-1);
  const results = event.toolResults.filter((r) => r.toolCallId === outer);
  if (results.length !== 1 || results[0].isError) return false;
  if (chain.length === 1 && results[0].toolName !== "working_context") return false;
  const calls = results[0].nestedCalls?.calls ?? [];
  for (const [i, id] of chain.slice(0, -1).entries()) {
    const matching = calls.filter((c) => c.id === id);
    if (
      matching.length !== 1 ||
      matching[0].status !== "ok" ||
      (i === 0 && matching[0].name !== "working_context")
    )
      return false;
  }
  // The issuer's tool results and extension bookkeeping may have landed since
  // execute(). Do not carry a request across a cut, another edit or navigation.
  const sm = ctx.sessionManager;
  for (let cursor = sm.getLeafId(); cursor !== leaf;) {
    const entry = cursor && sm.getEntry(cursor);
    if (
      !entry ||
      entry.type === "context_edit" ||
      entry.type === "compaction" ||
      entry.type === "branch_summary" ||
      (entry.type === "message" && entry.message.role !== "toolResult")
    )
      return false;
    cursor = entry.parentId;
  }
  return true;
}

function limits(pi: ExtensionAPI, ctx: ExtensionContext) {
  const model = ctx.model;
  const settings = SettingsManager.inMemory({ compaction: pi.getSettings().compaction }).getCompactionSettings(
    model,
  );
  // A virtual route may advertise a much larger window than the model that
  // actually answered. Pi resolves usage against the last physical route.
  const window =
    model?.api === "pi-virtual" || !model?.contextWindow
      ? (ctx.getContextUsage()?.contextWindow ?? 0)
      : model.contextWindow;
  return {
    capacity: Math.max(0, window - settings.reserveTokens),
    keep: settings.keepRecentTokens,
    enabled: settings.enabled,
  };
}

// Pi's session estimator invalidates usage after context edits. In Pi 1.10 the
// transport estimator sees only messages, so it can still size the next reply
// against the old prefix. Stop at a new measured reply or native summary.
function staleUsage(sm: ExtensionContext["sessionManager"]) {
  for (let cursor = sm.getLeafId(); cursor;) {
    const e = sm.getEntry(cursor);
    if (!e || e.type === "compaction") return false;
    cursor = e.parentId;
    if (e.type === "context_edit" && ownership(e, cursor ? sm.getEntry(cursor) : undefined)) return true;
    if (e.type !== "message" || e.message.role !== "assistant") continue;
    const m = e.message;
    if (
      m.stopReason !== "aborted" &&
      m.stopReason !== "error" &&
      m.usage &&
      calculateContextTokens(m.usage) > 0
    )
      return false;
  }
  return false;
}

// The 1.10 transport uses 3.5 chars/token without usage, versus Pi's 4.
// A small edit to a dense history can make the fallback *larger*. Bound the
// re-estimated prefix through the last applicable usage anchor. Later messages
// have identical costs on both paths. Pi's loader does not alias pi-ai subpaths.
function cheaperToRecount(messages: Parameters<typeof convertToLlm>[0]) {
  const projected = convertToLlm(messages);
  let newest = -Infinity,
    anchor = -1,
    measured = 0;
  for (const [i, m] of projected.entries()) {
    if (
      m.role === "assistant" &&
      m.timestamp >= newest &&
      m.stopReason !== "aborted" &&
      m.stopReason !== "error" &&
      m.usage
    ) {
      const tokens = calculateContextTokens(m.usage);
      if (tokens > 0) {
        measured = tokens;
        anchor = i;
      }
    }
    newest = Math.max(newest, m.timestamp);
  }
  if (anchor < 0) return false;
  let upper = 0;
  for (let i = 0; i <= anchor; i++) {
    const m = projected[i];
    if (m.role === "system") {
      upper += Math.ceil(getSystemMessageText(m).length / 3.5);
      for (const tools of [m.toolsAdded, m.toolsRemoved]) {
        if (tools?.length) upper += Math.ceil(JSON.stringify(tools).length / 3.5);
      }
    } else upper += Math.ceil((estimateTokens(m) * 4) / 3.5);
    if (upper >= measured) return false;
  }
  return true;
}

function snapshot(tokens: number | null, capacity: number) {
  const usage = tokens === null ? "usage not yet known" : `~${tokens} tokens used`;
  return {
    customType: METER,
    display: false,
    details: {},
    content: `[Carry · status only, not a request. Snapshot: ${usage}; automatic threshold ${capacity}. working_context gives a current estimate.]`,
  };
}

export default function carry(pi: ExtensionAPI) {
  registerRecall(pi);
  pi.on("context_with_system", (e, ctx) => {
    if (!staleUsage(ctx.sessionManager) || !cheaperToRecount(e.messages)) return;
    // Request copy only. Do not change timestamps, message bodies, system
    // patches, billing records or history. All older usage anchors are stale;
    // clearing just the last one would select the next stale prefix instead.
    return {
      messages: e.messages.map((m) =>
        m.role !== "assistant" || !m.usage
          ? m
          : {
              ...m,
              usage: { ...m.usage, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 },
            },
      ),
    };
  });
  let request: Request | undefined, frame: Frame | undefined;
  let off: (() => void) | undefined;
  let used = 0,
    incoming = 0,
    capacity = 0,
    automatic = false,
    warned = false;
  const parents = new Map<string, string>();
  function clear() {
    off?.();
    off = frame = request = undefined;
    parents.clear();
    used = incoming = capacity = 0;
    automatic = false;
  }
  function reset() {
    clear();
    warned = false;
  }
  function available() {
    return pi.getActiveTools().includes("carry_recall");
  }
  function propose(event: TurnEndEvent, ctx: ExtensionContext) {
    try {
      if (
        ctx.signal?.aborted ||
        event.message.role !== "assistant" ||
        event.outcome !== "completed" ||
        !["stop", "toolUse"].includes(event.message.stopReason) ||
        event.entries.some((e) => e.type === "compaction" || e.type === "context_edit") ||
        !available()
      )
        return;
      // Tools may have switched models, altered settings, or had their final
      // result rewritten after our message_end hook. Recompute before committing.
      const final = limits(pi, ctx);
      if (request && completed(event, ctx, request)) {
        const action = request.action;
        if ("edits" in action) {
          return { entries: [...event.entries, ...withReceipts(action.edits, "manual")] };
        }
        const cut = checkpoint(event, action.working, final.capacity);
        if (cut) return { entries: [...event.entries, cut] };
      }
      if (!final.enabled || !final.capacity) return;
      const usage = calculateContextTokens(event.message.usage);
      if (!usage) return;
      const batch = event.toolResults.reduce((sum, result) => sum + estimateTokens(result), 0);
      const tokens = usage + batch;
      if (tokens > final.capacity) {
        const edits = plan(event, tokens, final.capacity, final.keep, ctx.sessionManager.getBranch().length);
        if (edits.length) return { entries: [...event.entries, ...withReceipts(edits, "auto")] };
        return; // Pi gets the unabridged evidence when pruning would not suffice.
      }
      if (
        !warned &&
        batch &&
        tokens + batch > final.capacity &&
        ctx.model?.api !== "pi-virtual" &&
        pi.getActiveTools().includes("working_context")
      ) {
        const note = snapshot(tokens, final.capacity);
        const queued = event.context.pendingMessages.reduce((n, m) => n + estimateTokens(m), 0);
        const projected = ctx.getContextUsage()?.tokens ?? tokens;
        if (
          Math.max(tokens, projected) + queued + Math.ceil(note.content.length / 4) >= final.capacity ||
          event.entries.some((e) => e.type === "custom_message")
        )
          return;
        warned = true;
        return { entries: [...event.entries, { type: "custom_message" as const, ...note }] };
      }
    } finally {
      clear();
    }
  }
  // Pi constructs multiple branch previews per subscribed turn. Only subscribe
  // when there is a proposal, pressure, or another result this size won't fit.
  function arm() {
    off ??= pi.on("turn_end", propose);
  }
  pi.on("turn_start", clear);
  pi.on("agent_end", reset);
  pi.on("session_tree", reset);
  pi.on("session_shutdown", reset);
  pi.on("tool_execution_start", (e) => {
    if (e.parentToolCallId) parents.set(e.toolCallId, e.parentToolCallId);
  });
  pi.on("before_agent_start", (e, ctx) => {
    // A router may use the last user-role item to choose the next model.
    // Do not turn a meter into routing input; inspection is still available.
    if (ctx.model?.api === "pi-virtual" || !available() || !pi.getActiveTools().includes("working_context"))
      return;
    const { capacity, enabled } = limits(pi, ctx);
    if (!enabled || !capacity) return;
    // Append only: a changing request-only suffix breaks provider continuation.
    const tokens = ctx.getContextUsage()?.tokens ?? null;
    const note = snapshot(tokens, capacity);
    const prompt =
      e.messageType === "user"
        ? [{ type: "text" as const, text: e.prompt }, ...(e.images ?? [])]
        : e.message.content;
    const next = estimateTokens({ role: "user", timestamp: 0, content: prompt });
    if (tokens !== null && tokens + next + Math.ceil(note.content.length / 4) >= capacity) return;
    return { message: note };
  });
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role === "assistant") {
      if (!ctx.model || !["stop", "toolUse"].includes(message.stopReason)) return;
      ({ capacity, enabled: automatic } = limits(pi, ctx));
      used = calculateContextTokens(message.usage);
    } else if (message.role === "toolResult" && used > 0) {
      const size = estimateTokens(message);
      incoming += size;
      used += size;
    } else return;
    if (automatic && capacity > 0 && used + (warned ? 0 : incoming) > capacity) arm();
  });
  pi.registerTool({
    name: "working_context",
    label: "Working context",
    description:
      "Inspect context with {} (24 entries, largest first; sort:'recent' or offset for more). Optionally shorten older messages via edits:[{ref,text}] (empty text omits body), OR write a checkpoint via working. One batch per turn. Proposals apply at successful turn end, not immediately. Originals stay available via carry_recall.",
    promptSnippet: "Inspect context, shorten or omit older messages, or write a checkpoint",
    promptGuidelines: [
      "Use working_context to shorten bulky results when useful. Keep the goal, constraints, corrections, evidence references and remaining work. Prefer exact originals to guesses. Avoid needless changes to cached history; automatic pruning and Pi summaries do not require your intervention.",
    ],
    parameters,
    outputSchema: Type.Object(
      {},
      {
        additionalProperties: true,
        description:
          "Inspection: {tokens,capacity,entries:[{ref,role,tokens,editable,excerpt?}],next?}; change: {status,action,count}",
      },
    ),
    async execute(call, options, signal, _update, ctx) {
      signal?.throwIfAborted();
      const sm = ctx.sessionManager;
      if (!frame || frame.session !== sm.getSessionId() || frame.leaf !== sm.getLeafId()) frame = inspect(ctx);
      const current = limits(pi, ctx);
      if (options.working === undefined && !options.edits) {
        const info = view(
          frame,
          options,
          current.capacity,
          current.enabled && available() && !!current.capacity,
        );
        const text = JSON.stringify(info);
        return { content: [{ type: "text", text }], structuredContent: JSON.parse(text), details: {} };
      }
      if (!available()) throw Error("Enable carry_recall before editing context");
      if (request) throw Error("One change per turn. Combine edits in one batch.");
      if (!current.capacity && options.working !== undefined)
        throw Error("No usable model window for a checkpoint");
      const chain = [call];
      while (parents.has(chain.at(-1)!)) {
        const parent = parents.get(chain.at(-1)!)!;
        if (chain.includes(parent)) throw Error("Ambiguous tool ancestry");
        chain.push(parent);
      }
      if (!frame.leaf || !frame.issuer || frame.calls.filter((id) => id === chain.at(-1)).length !== 1) {
        throw Error("No matching assistant call on this branch");
      }
      const action = prepare(frame, options);
      request = { session: frame.session, leaf: frame.leaf, issuer: frame.issuer, signal, chain, action };
      arm();
      const info = {
        status: "proposed",
        action: "working" in action ? "checkpoint" : "edits",
        count: "edits" in action ? action.edits.length : 1,
      };
      return { content: [{ type: "text", text: JSON.stringify(info) }], structuredContent: info, details: {} };
    },
  });
}
