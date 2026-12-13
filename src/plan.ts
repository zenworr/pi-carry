import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { estimateTokens, type ContextEditEntryDraft, type TurnEndEvent } from "@earendil-works/pi-coding-agent";

// Pi sets the trigger and recent history to keep, including per-model overrides.
// These constants only control how much to archive at that boundary.
const MIN_RESULT = 160;
const TARGET = 0.72;
// Pi 1.10 scans the entire raw branch per edit in both preview and commit.
// Bound that product, including old pre-compaction entries. See bench/pressure.mjs.
const BRANCH_VISITS_PER_PASS = 250_000;

export function systemSize(event: TurnEndEvent) {
  const system = getCurrentSystemMessage(event.context.contextMessages.filter((m) => m.role === "system"));
  return system ? estimateTokens(system) : 0;
}

function marker(ref: string): string {
  return `[Archived tool output. Recover with carry_recall({ref:"${ref}"}).]`;
}

export function editLimit(depth: number): number {
  // Each persisted edit includes a metadata receipt, so bound the growth too.
  return Math.floor((Math.sqrt(depth * depth + 8 * BRANCH_VISITS_PER_PASS) - depth) / 4);
}

/** Only replace old result bodies, never calls, pairing metadata or other edits. */
export function plan(
  event: TurnEndEvent,
  used: number,
  capacity: number,
  keep: number,
  depth: number,
): ContextEditEntryDraft[] {
  const limit = editLimit(depth);
  if (used <= capacity || capacity <= 0 || !limit) return [];
  const { contextEntries } = event.context;
  const current = contextEntries.findIndex((e) => e.sourceEntry.id === event.messageEntryId);
  if (current < 1) return [];
  const edited = new Set<string>();
  for (const { sourceEntry: e } of contextEntries) if (e.type === "context_edit") edited.add(e.targetId);

  // Pi invalidates the last provider usage after an edit and estimates from
  // scratch. Check both bases so an edit doesn't immediately force a summary.
  const cold: { id: string; size: number }[] = [];
  let suffix = 0;
  for (let i = contextEntries.length - 1; i >= 0; i--) {
    const { sourceEntry: e, messages } = contextEntries[i];
    const size = messages.reduce((s, m) => s + (m.role === "system" ? 0 : estimateTokens(m)), 0);
    // Protect the whole current turn even when one new output exceeds keep.
    if (
      i < current &&
      suffix >= keep &&
      size >= MIN_RESULT &&
      !edited.has(e.id) &&
      e.type === "message" &&
      e.message.role === "toolResult" &&
      messages[0]?.role === "toolResult"
    ) {
      cold.push({ id: e.id, size });
    }
    suffix += size;
  }
  const pending = event.context.pendingMessages?.reduce((n, m) => n + estimateTokens(m), 0) ?? 0;
  let remaining = Math.max(used, suffix + systemSize(event)) + pending;
  const edits: ContextEditEntryDraft[] = [];
  cold.reverse(); // oldest first; if a batch is too large prefer the biggest savings
  if (cold.length > limit) cold.sort((a, b) => b.size - a.size);
  for (const { id, size } of cold.slice(0, limit)) {
    const text = marker(id);
    edits.push({ type: "context_edit", targetId: id, replacement: { content: [{ type: "text", text }] } });
    remaining -= size - Math.ceil(text.length / 4);
    if (remaining <= capacity * TARGET) break;
  }
  // A tiny batch can invalidate almost the whole prompt cache, only to
  // repeat a turn later. If branch depth capped the batch, require the full
  // target. Otherwise accept a smaller win if it still makes room for a
  // fresh recent tail. Leave the evidence intact for Pi when neither fits.
  const target = capacity * TARGET;
  const ceiling = cold.length > limit ? target : Math.max(target, capacity - keep);
  return remaining <= ceiling ? edits : [];
}
