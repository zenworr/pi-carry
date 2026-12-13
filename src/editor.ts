import {
  estimateTokens,
  type CompactionEntryDraft,
  type ContextEditEntryDraft,
  type ExtensionContext,
  type ProjectedSessionEntry,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { METER, ownership } from "./ownership.ts";
import { editLimit, systemSize } from "./plan.ts";

export const parameters = Type.Object(
  {
    sort: Type.Optional(Type.Union([Type.Literal("largest"), Type.Literal("recent")])),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    edits: Type.Optional(
      Type.Array(
        Type.Object(
          {
            ref: Type.String({ minLength: 1 }),
            text: Type.String({ description: "Shorter assistant note, or empty to omit the body" }),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, description: "One batch of replacements by active entry ID" },
      ),
    ),
    working: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Instead of edits: replace the history before this turn with a self-contained checkpoint",
      }),
    ),
  },
  { additionalProperties: false },
);
export type Options = Static<typeof parameters>;
type Item = {
  ref: string;
  role: string;
  tool?: string;
  tokens: number;
  editable: boolean;
  excerpt?: string;
  edited?: string;
};
export type Frame = {
  session: string;
  leaf: string | null;
  issuer: string;
  calls: string[];
  limit: number;
  entries: Map<string, Item>;
  used: number;
  approximate: boolean;
  recent?: Item[];
  largest?: Item[];
};

// Use Pi's projected messages for visibility, never raw history or tool arguments.
export function inspect(ctx: ExtensionContext): Frame {
  const sm = ctx.sessionManager;
  const projection = sm.buildSessionProjection();
  const issuer = projection.entries.findLast((e) => e.messages.some((m) => m.role === "assistant"));
  const calls =
    issuer?.messages.flatMap((m) =>
      m.role === "assistant" ? m.content.flatMap((b) => (b.type === "toolCall" ? [b.id] : [])) : [],
    ) ?? [];
  const edited = new Map<string, string>();
  const foreign = new Set<string>();
  for (const { sourceEntry: e } of projection.entries) {
    if (e.type !== "context_edit") continue;
    const kind = ownership(e, e.parentId ? sm.getEntry(e.parentId) : undefined);
    if (!kind) foreign.add(e.targetId);
    edited.set(e.targetId, kind ?? "external");
  }
  const entries = new Map<string, Item>();
  let approximate = 0,
    prior = true;
  for (const row of projection.entries) {
    const id = row.sourceEntry.id;
    if (row === issuer) prior = false;
    for (const m of row.messages) {
      if (m.role === "bashExecution" && m.excludeFromContext) continue;
      const tokens = estimateTokens(m);
      approximate += tokens;
      if (m.role === "system" || (m.role === "custom" && m.customType === METER) || foreign.has(id)) continue;
      const item = itemFor(row, m, prior, tokens);
      if (item) entries.set(id, { ...item, edited: edited.get(id) });
    }
  }
  const measured = ctx.getContextUsage()?.tokens;
  return {
    session: sm.getSessionId(),
    leaf: sm.getLeafId(),
    issuer: issuer?.sourceEntry.id ?? "",
    calls,
    limit: editLimit(sm.getBranch().length),
    entries,
    used: measured ?? approximate,
    approximate: measured == null,
  };
}

function itemFor(
  row: ProjectedSessionEntry,
  m: ProjectedSessionEntry["messages"][number],
  prior: boolean,
  tokens: number,
): Item | undefined {
  const ref = row.sourceEntry.id;
  if (m.role === "system") return;
  if (m.role === "branchSummary" || m.role === "compactionSummary" || m.role === "bashExecution") {
    return { ref, role: m.role, tokens, editable: false };
  }
  const content = m.content;
  const excerpt = (
    typeof content === "string" ? content : content?.find((b) => b.type === "text")?.text
  )?.slice(0, 88);
  if (m.role === "assistant" && (m.stopReason === "aborted" || m.stopReason === "error")) return;
  const paired = m.role === "assistant" && m.content.some((c) => c.type === "toolCall");
  const editable =
    prior &&
    !paired &&
    (m.role !== "custom" || row.sourceEntry.type === "custom_message") &&
    (m.role !== "assistant" || !!excerpt);
  return {
    ref,
    role: m.role,
    tool: m.role === "toolResult" ? m.toolName : undefined,
    tokens,
    editable,
    excerpt,
  };
}

export function view(frame: Frame, options: Options, capacity: number, automatic: boolean) {
  const recent = (frame.recent ??= [...frame.entries.values()].reverse());
  const items =
    options.sort === "recent" ? recent : (frame.largest ??= recent.toSorted((a, b) => b.tokens - a.tokens));
  const start = options.offset ?? 0;
  const end = start + 24;
  return {
    tokens: frame.used,
    estimated: frame.approximate,
    capacity: capacity || null,
    automatic,
    batchLimit: frame.limit,
    count: items.length,
    entries: items.slice(start, end),
    next: end < items.length ? end : undefined,
  };
}

export type Action = { edits: ContextEditEntryDraft[] } | { working: string };
export function prepare(frame: Frame, options: Options): Action {
  if (options.sort || options.offset !== undefined) throw Error("Use sort and offset only when inspecting");
  if (options.working !== undefined) {
    if (options.edits) throw Error("Choose edits or working, not both");
    if (!options.working.trim()) throw Error("A checkpoint cannot be blank");
    return { working: options.working };
  }
  const batch = options.edits;
  if (!frame.limit)
    throw Error("Branch too large for individual edits; use a checkpoint or allow native compaction");
  if (!batch?.length || batch.length > frame.limit)
    throw Error(`Use 1–${frame.limit} edits on this branch, or a checkpoint`);
  const seen = new Set<string>();
  let saving = 0;
  const edits: ContextEditEntryDraft[] = batch.map(({ ref, text }) => {
    const item = frame.entries.get(ref);
    if (!item?.editable) throw Error(`Not an editable earlier entry: ${ref}. Inspect working_context first.`);
    if (seen.has(ref)) throw Error(`Duplicate edit for ${ref}`);
    seen.add(ref);
    // Native edits preserve role. Never present an assistant's replacement as
    // a verbatim user instruction or the original output of a tool.
    const note = text.trim()
      ? `[Assistant note about ${item.role}; not the original. carry_recall ref ${ref}]\n${text}`
      : `[Body omitted by assistant. carry_recall ref ${ref}]`;
    saving += item.tokens - Math.ceil(note.length / 4);
    return { type: "context_edit", targetId: ref, replacement: { content: [{ type: "text", text: note }] } };
  });
  if (saving <= 0) throw Error("This batch would not shorten context, including its recovery markers");
  return { edits };
}

export function checkpoint(
  event: TurnEndEvent,
  working: string,
  capacity: number,
): CompactionEntryDraft | undefined {
  const entries = event.context.contextEntries;
  const current = entries.findIndex((e) => e.sourceEntry.id === event.messageEntryId);
  if (current < 1) return;
  // A checkpoint is a tool call, not the answer. Preserve any immediately
  // preceding request(s) in their own roles so the next response still has
  // the exact instructions (including attached images and required format).
  // Never reach back through a tool turn: those results may be the very
  // material the model is trying to put away.
  let first = current;
  for (let i = current - 1; i >= 0; i--) {
    const { messages } = entries[i];
    if (messages.some((m) => !["user", "custom", "system"].includes(m.role))) break;
    if (messages.some((m) => m.role === "user" || (m.role === "custom" && m.customType !== METER))) first = i;
  }
  // A steering correction can be contiguous while the original request is
  // not. Point to the latest *dropped* user entry without repeating it or
  // directing the model to follow old instructions over newer ones.
  const previous = entries.slice(0, first).findLast((e) => e.messages.some((m) => m.role === "user"));
  const ref = previous?.sourceEntry.id;
  const edited = ref && entries.some(({ sourceEntry: e }) => e.type === "context_edit" && e.targetId === ref);
  const reminder =
    ref && !edited
      ? `Earlier user entry: carry_recall({ref:"${ref}"}). Check the objective if needed; newer requests take precedence.\n\n`
      : "Recheck the objective and recent requests with carry_recall if needed.\n\n";
  const summary = "Working checkpoint written by the assistant, not a user instruction. " + reminder + working;
  // At the tip, another cut may be impossible. Check the replayed system, the
  // issuing call (which also contains the note), parallel results and queue.
  const cost = Math.ceil(summary.length / 4);
  let discarded = 0,
    retained = systemSize(event);
  for (const [i, entry] of entries.entries()) {
    for (const m of entry.messages) {
      if (m.role === "system") continue;
      if (i < first) discarded += estimateTokens(m);
      else retained += estimateTokens(m);
    }
  }
  for (const m of event.context.pendingMessages) retained += estimateTokens(m);
  if (discarded <= cost || retained + cost > capacity) return;
  return { type: "compaction", firstKeptEntryId: entries[first].sourceEntry.id, summary };
}
