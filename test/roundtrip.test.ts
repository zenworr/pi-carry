import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { recall } from "../src/recall.ts";
import { withReceipts } from "../src/ownership.ts";

async function data(...args: Parameters<typeof recall>) {
  const value = (await recall(...args)).content[0];
  assert(value.type === "text");
  return JSON.parse(value.text);
}

test("deterministic multi-block text, empty blocks, Unicode and literal search round trips", async () => {
  const sm = SessionManager.inMemory();
  let seed = 913;
  const random = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  };
  for (let trial = 0; trial < 80; trial++) {
    const parts = Array.from(
      { length: 1 + random(10) },
      () => ["", "\n", '"\\', "X🌒Y", "αβγ", "01", " ".repeat(13)][random(7)],
    );
    if (trial % 8 === 0) parts.unshift("u".repeat(65533) + "XYZABC");
    const ref = sm.appendCustomMessageEntry(
      "record",
      parts.map((text) => ({ type: "text", text })),
      false,
    );
    const source = parts.join("\n");
    const width = source.length > 500 ? 7999 : 1 + random(30);
    let restored = "",
      offset = 0;
    do {
      const p = await data(sm, { ref, length: width, offset });
      assert.equal(p.length, source.length);
      assert.equal(p.text, source.slice(offset, offset + width));
      restored += p.text;
      offset = p.next;
    } while (offset);
    assert.equal(restored, source);
    for (let i = 0; i < 8; i++) {
      const from = random(source.length + 1);
      const query = source.slice(from, from + 1 + random(55));
      if (!query) continue;
      const beginning = random(from + 1);
      const r = await data(sm, { ref, query, offset: beginning, length: 42 });
      assert.equal(r.offset, source.indexOf(query, beginning));
      assert.equal(r.text, source.slice(r.offset, r.offset + 42));
    }
  }
});

test("a foreign edit added above the cursor is honored on a later page", async () => {
  const sm = SessionManager.inMemory();
  const first = sm.appendMessage({ role: "user", content: "NEEDLE PRIVATE", timestamp: 1 });
  for (let n = 0; n < 12; n++) sm.appendMessage({ role: "user", content: "NEEDLE " + n, timestamp: n + 2 });
  const page = await data(sm, { query: "NEEDLE" });
  assert(page.before);
  sm.appendContextEdit(first, null);
  assert.deepEqual((await data(sm, { query: "NEEDLE", before: page.before })).results, []);
  sm.branch(first);
  await assert.rejects(recall(sm, { before: page.before }), /cursor/);
});

test("a mixed batch never returns sibling, hidden or private metadata, and limits the total text", async () => {
  const sm = SessionManager.inMemory();
  const root = sm.appendCustomEntry("root", { x: "PRIVATE" });
  const sibling = sm.appendCustomMessageEntry("other", "PRIVATE", false);
  sm.branch(root);
  const refs = Array.from({ length: 8 }, (_, n) =>
    sm.appendMessage({
      role: "toolResult",
      toolCallId: "tool" + n,
      timestamp: n,
      toolName: "report",
      isError: false,
      content: [{ type: "text", text: "x".repeat(30000) }],
      details: { key: "PRIVATE" },
    }),
  );
  const hidden = sm.appendCustomMessageEntry("omitted", "PRIVATE", false);
  sm.appendContextEdit(hidden, null);
  const batch = await data(sm, { refs: [root, sibling, ...refs, hidden] });
  assert.deepEqual(batch.missing, [root, sibling, hidden]);
  assert.equal(batch.results.length, 8);
  assert.doesNotMatch(JSON.stringify(batch), /PRIVATE/);
  assert(batch.results.reduce((n: number, p: { text: string }) => n + p.text.length, 0) <= 8000);
  for (const x of batch.results) assert.equal(x.next, x.text.length);
});

test("64 parallel scans reject a mid-scan omission rather than releasing stale originals", async () => {
  const sm = SessionManager.inMemory();
  const ref = sm.appendCustomMessageEntry("evidence", "PRIVATE", false);
  for (let n = 0; n < 2500; n++) sm.appendCustomMessageEntry("later", "visible".repeat(42), false);
  // Start all lookups at the same tip, then yield once as each begins its scan.
  const pending = Array.from({ length: 64 }, () => recall(sm, { query: "PRIVATE" }));
  sm.appendContextEdit(ref, null);
  const all = await Promise.allSettled(pending);
  assert(all.every((r) => r.status === "rejected"));
});

test("manual ownership survives repeated compactions, not an unrelated later edit", async () => {
  const sm = SessionManager.inMemory();
  const original = sm.appendCustomMessageEntry("test", "OLD", false);
  for (let i = 0; i < 10; i++) {
    for (const d of withReceipts(
      [
        {
          type: "context_edit",
          targetId: original,
          replacement: { content: [{ type: "text", text: `new ${i}` }] },
        },
      ],
      "manual",
    )) {
      if (d.type === "custom") sm.appendCustomEntry(d.customType, d.data);
      else sm.appendContextEdit(d.targetId, d.replacement);
    }
    sm.appendCompaction(`summary ${i}`, original, 1200);
    assert.equal((await data(sm, { ref: original })).text, "OLD");
  }
  sm.appendContextEdit(original, null);
  await assert.rejects(data(sm, { ref: original }));
});
