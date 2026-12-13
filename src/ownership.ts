import { createHash } from "node:crypto";
import type {
  ContextEditEntry,
  ContextEditEntryDraft,
  CustomEntryDraft,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";

// Pi does not record an author on context_edit. A visible string (even an exact
// copy of our marker) must never be enough to bypass someone else's redaction.
const RECEIPT = "pi-carry:edit:v1";
export const METER = "pi-carry:meter:v1";
type Kind = "auto" | "manual";

function digest(edit: Pick<ContextEditEntry, "targetId" | "replacement">, kind: Kind) {
  return createHash("sha256")
    .update(JSON.stringify([kind, edit.targetId, edit.replacement]))
    .digest("hex");
}

// Persist a receipt immediately before each edit, on the same branch. This is
// provenance, not authentication: all extensions in the process are trusted.
export function withReceipts(
  edits: ContextEditEntryDraft[],
  kind: Kind,
): (CustomEntryDraft | ContextEditEntryDraft)[] {
  return edits.flatMap((edit) => [
    { type: "custom", customType: RECEIPT, data: { kind, target: edit.targetId, hash: digest(edit, kind) } },
    edit,
  ]);
}

export function ownership(edit: ContextEditEntry, parent?: SessionEntry): Kind | undefined {
  if (!parent || edit.parentId !== parent.id || parent.type !== "custom" || parent.customType !== RECEIPT)
    return;
  const data = parent.data as { kind?: Kind; target?: string; hash?: string } | undefined;
  if (!data || (data.kind !== "auto" && data.kind !== "manual") || data.target !== edit.targetId) return;
  if (data.hash === digest(edit, data.kind)) return data.kind;
}
