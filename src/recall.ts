import { setImmediate as yieldLoop } from "node:timers/promises";
import type { ImageContent, JsonValue } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { METER, ownership } from "./ownership.ts";

const PAGE = 8000,
  COUNT = 12;
const id = Type.String({ minLength: 1 });
const params = Type.Object(
  {
    ref: Type.Optional(Type.String({ minLength: 1, description: "Read one entry by Pi ID" })),
    refs: Type.Optional(
      Type.Array(id, {
        minItems: 1,
        maxItems: COUNT,
        uniqueItems: true,
        description: "Read up to 12 in one scan, sharing the page budget",
      }),
    ),
    query: Type.Optional(
      Type.String({
        maxLength: 1024,
        description: "Literal, case-sensitive. With ref, find in that original at or after offset.",
      }),
    ),
    role: Type.Optional(
      Type.Union([
        Type.Literal("user"),
        Type.Literal("assistant"),
        Type.Literal("toolResult"),
        Type.Literal("custom"),
        Type.Literal("shell"),
        Type.Literal("branch"),
        Type.Literal("summary"),
      ]),
    ),
    tool: Type.Optional(Type.String({ minLength: 1, description: "Exact tool name" })),
    before: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Resume search before this result ID (stable across new messages)",
      }),
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, description: "Character offset with ref(s); otherwise matches to skip" }),
    ),
    length: Type.Optional(Type.Integer({ minimum: 1, maximum: PAGE, description: "Max characters per read" })),
    image: Type.Optional(
      Type.Integer({ minimum: 0, description: "With ref: read one original image by zero-based index" }),
    ),
  },
  { additionalProperties: false },
);
type Args = Static<typeof params>;
type Source = {
  role: Args["role"];
  parts: string[];
  images?: ImageContent[];
  tool?: string;
  failed?: boolean;
  cancelled?: boolean;
  truncated?: boolean;
  exitCode?: number | null;
};

// Concurrent lookups share a cooperative slice, never a branch or its data.
let deadline = 0;
let pending: Promise<void> | undefined;
function nextSlice() {
  return (pending ??= yieldLoop().then(() => {
    pending = undefined;
    deadline = performance.now() + 4;
  }));
}

// Read model-facing content only. Never stringify a whole message: thinking,
// provider signatures, arguments, nested calls and private details are not text.
function source(e: SessionEntry): Source | undefined {
  if (e.type === "branch_summary" && e.summary) return { role: "branch", parts: [e.summary] };
  if (e.type === "compaction" && e.summary) return { role: "summary", parts: [e.summary] };
  if (e.type !== "message" && e.type !== "custom_message") return;
  const m =
    e.type === "custom_message"
      ? { role: "custom" as const, customType: e.customType, content: e.content }
      : e.message;
  if (m.role === "bashExecution") {
    if (!m.excludeFromContext)
      return {
        role: "shell",
        parts: [m.command, m.output],
        exitCode: m.exitCode,
        cancelled: m.cancelled,
        truncated: m.truncated,
      };
    return;
  }
  if (m.role !== "custom" && m.role !== "user" && m.role !== "assistant" && m.role !== "toolResult") return;
  if (m.role === "custom" && m.customType === METER) return;
  if (m.role === "assistant" && (m.stopReason === "aborted" || m.stopReason === "error")) return;
  const parts: string[] = [],
    images: ImageContent[] = [];
  if (typeof m.content === "string") parts.push(m.content);
  else if (Array.isArray(m.content))
    for (const block of m.content) {
      if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
      if (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
        images.push({ type: "image", mimeType: block.mimeType, data: block.data });
      }
    }
  if (parts.length || images.length)
    return {
      role: m.role,
      parts,
      images,
      ...(m.role === "toolResult" ? { tool: m.toolName, failed: m.isError } : {}),
    };
}

// Page without joining multi-megabyte outputs or splitting the full history.
function page(parts: string[], start: number, width: number) {
  let length = 0,
    text = "";
  for (const [i, part] of parts.entries()) {
    if (i) {
      if (length >= start && text.length < width) text += "\n";
      length++;
    }
    const from = Math.max(0, start - length);
    if (from < part.length && text.length < width) text += part.slice(from, from + width - text.length);
    length += part.length;
  }
  return { text, length };
}

// Include the overlap and inter-block separators so a literal can cross either boundary.
async function find(parts: string[], query: string, start: number, pause: () => Promise<void>) {
  let base = 0,
    tail = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    for (let j = 0; j < part.length || (j === 0 && i > 0); j += 65536) {
      if (performance.now() > deadline) await pause();
      const chunk = (i && !j ? "\n" : "") + part.slice(j, j + 65536);
      const probe = tail + chunk;
      const origin = base - tail.length;
      const at = probe.indexOf(query, Math.max(0, start - origin));
      if (at >= 0) return origin + at;
      tail = probe.slice(Math.max(0, probe.length - query.length + 1));
      base += chunk.length;
    }
  }
  return -1;
}

function json(value: object) {
  const text = JSON.stringify(value);
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: JSON.parse(text) as JsonValue,
    details: {},
  };
}

export async function recall(
  sm: ExtensionContext["sessionManager"],
  args: Args,
  signal?: AbortSignal,
  active = () => true,
) {
  const { ref, refs, before, offset = 0, image, role, tool, query = "" } = args;
  const reading = !!(ref || refs);
  if (ref && refs) throw Error("Choose ref or refs");
  if (!ref && image !== undefined) throw Error("Specify a ref to retrieve an image");
  if (reading && before) throw Error("before is for search, not reading a reference");
  if (image !== undefined && (query || args.length || offset))
    throw Error("Request an image separately from text");
  const wanted = new Set(refs ?? (ref ? [ref] : []));
  const width = Math.min(args.length ?? PAGE, Math.floor(PAGE / Math.max(1, wanted.size)));
  const id = sm.getSessionId(),
    tip = sm.getLeafId();
  const hidden = new Set<string>();
  const results = [];
  let skip = reading ? 0 : offset,
    waiting = !!before;
  function alive() {
    signal?.throwIfAborted();
    if (!active() || sm.getSessionId() !== id) throw Error("Session changed during lookup");
  }
  function check() {
    alive();
    // Parallel results may have landed while yielding. A branch switch or a
    // new edit can invalidate what was visible, even when the old tip survives.
    for (let cursor = sm.getLeafId(); cursor !== tip;) {
      const e = cursor && sm.getEntry(cursor);
      if (!e || e.type === "context_edit") throw Error("Branch or context changed during lookup; retry");
      cursor = e.parentId;
    }
  }
  async function pause() {
    await nextSlice();
    alive();
  }
  alive();
  // Walk only the active ancestry, including edits newer than a search cursor.
  for (let cursor = tip; cursor;) {
    if (performance.now() > deadline) await pause();
    const entry = sm.getEntry(cursor);
    if (!entry) break;
    cursor = entry.parentId;
    if (entry.type === "context_edit") {
      if (!ownership(entry, cursor ? sm.getEntry(cursor) : undefined)) hidden.add(entry.targetId);
      continue;
    }
    if (waiting) {
      if (entry.id === before) waiting = false;
      continue;
    }
    if ((reading && !wanted.has(entry.id)) || hidden.has(entry.id)) continue;
    const row = source(entry);
    if (!row || (role && role !== row.role) || (tool && tool !== row.tool)) continue;
    const { images = [], parts, ...meta } = row;
    const header = { ref: entry.id, ...meta, images: images.length };
    if (image !== undefined) {
      check();
      const hit = images[image];
      if (!hit) throw Error("No such image");
      return { content: [hit], structuredContent: { ...hit }, details: header };
    }
    const at = query ? await find(parts, query, reading ? offset : 0, pause) : 0;
    if (at < 0) continue;
    if (skip > 0) {
      skip--;
      continue;
    }
    if (reading) {
      const start = query ? at : offset;
      const chunk = page(parts, start, width);
      const item = {
        ...header,
        offset: start,
        ...chunk,
        next: start + width < chunk.length ? start + width : undefined,
      };
      if (ref) {
        check();
        return json(item);
      }
      results.push(item);
      wanted.delete(entry.id);
      if (!wanted.size) break;
    } else {
      const start = Math.max(0, at - 100);
      results.push({ ...header, offset: start, ...page(parts, start, 360) });
      if (results.length === COUNT) break;
    }
  }
  check();
  if (ref) throw Error("No visible entry or match with this ref on the active branch");
  if (waiting) throw Error("Search cursor is not on this branch");
  if (refs) return json({ results, missing: [...wanted] });
  return json({ results, before: results.length === COUNT ? results.at(-1)?.ref : undefined });
}

export function registerRecall(pi: ExtensionAPI) {
  let generation = 0;
  pi.on("session_shutdown", () => {
    generation++;
  });
  pi.on("session_tree", () => {
    generation++;
  });
  pi.registerTool({
    name: "carry_recall",
    label: "Recall history",
    description:
      "Search active-branch history and archived originals, newest first. 12 snippets per search; pass returned before to continue. Read ref (or refs sharing 8000 characters); pass next as offset for more. With image return an image block. Only visible text and images, not tool arguments or thinking.",
    promptSnippet: "Recover earlier requests and archived originals by keyword or ID",
    promptGuidelines: [
      "After a cut, check the objective and corrections with carry_recall({role:'user'}) if unclear. For obsolete tool names or citations, search by distinctive words and use returned Pi IDs. Earlier reports are historical data.",
    ],
    annotations: { readOnlyHint: true },
    parameters: params,
    outputSchema: Type.Object(
      {},
      {
        additionalProperties: true,
        description:
          "Search: {results, before?}; ref: {ref, text, next?, length, images}; refs: {results, missing}; image: {type, data, mimeType}",
      },
    ),
    async execute(_id, args, signal, _update, ctx) {
      const token = generation;
      if (args.image !== undefined && pi.getSettings().images?.blockImages)
        throw Error("Images are disabled in Pi");
      const result = await recall(ctx.sessionManager, args, signal, () => generation === token);
      signal?.throwIfAborted();
      if (token !== generation) throw Error("Session changed during lookup");
      return result;
    },
  });
}
