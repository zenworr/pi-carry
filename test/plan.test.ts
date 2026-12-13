import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionManager, type TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { plan } from "../src/plan.ts";

function fixture(sizes: number[]) {
  const sm = SessionManager.inMemory();
  const assistant = {
    role: "assistant" as const,
    model: "fixture",
    api: "openai-responses",
    provider: "openai",
    timestamp: 0,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  sm.appendMessage({
    ...assistant,
    stopReason: "toolUse",
    content: sizes.map((_, i) => ({ type: "toolCall" as const, id: `r${i}`, name: "report", arguments: {} })),
  });
  const results = sizes.map((n, i) =>
    sm.appendMessage({
      role: "toolResult",
      toolName: "report",
      toolCallId: `r${i}`,
      timestamp: i,
      content: [{ type: "text", text: "r".repeat(n * 4) }],
      isError: i === 0,
    }),
  );
  const messageEntryId = sm.appendMessage({
    ...assistant,
    stopReason: "stop",
    content: [{ type: "text", text: "Next turn" }],
  });
  const projection = sm.buildSessionProjection();
  const event = {
    messageEntryId,
    context: { contextEntries: projection.entries, contextMessages: projection.messages },
  } as TurnEndEvent;
  return { sm, results, event };
}

test("small results and the protected recent suffix remain untouched", () => {
  const { sm, event, results } = fixture([100, 4000, 4000, 4000]);
  const edits = plan(event, 12150, 12000, 3000, 4);
  assert.deepEqual(
    edits.map((e) => e.targetId),
    [results[1]],
  );
  const before = JSON.stringify(sm.getEntries());
  assert.equal(plan(event, 12150, 12000, 12000, 4).length, 0);
  assert.equal(JSON.stringify(sm.getEntries()), before);
});

test("Pi's post-edit projection must fit even when the last provider estimate was smaller", () => {
  const { event } = fixture([3000, 13000]);
  assert.equal(plan(event, 12010, 12000, 2000, 3).length, 0);
});

test("long raw branches bound validation cost, or fall back without hiding evidence", () => {
  const { event } = fixture(Array(100).fill(320));
  assert.equal(plan(event, 41000, 40000, 1000, 42444).length, 0);
  assert.equal(plan(event, 40100, 40000, 1000, 42444).length, 0);
  assert.ok(plan(event, 41000, 40000, 1000, 101).length > 2);
});

test("a depth-limited batch must buy real headroom, not churn the prompt cache", () => {
  const { event } = fixture(Array(300).fill(1500));
  for (const depth of [5000, 15000, 19600, 70000]) {
    for (let turn = 0; turn < 8; turn++) {
      assert.deepEqual(plan(event, 484000 + 1500 * turn, 483616, 20000, depth + 2 * turn), []);
    }
  }
  const mixed = fixture([...Array(20).fill(19000), ...Array(25).fill(2000)]);
  const edits = plan(mixed.event, 490000, 483616, 20000, 19600);
  assert.equal(edits.length, 8);
  assert(edits.every((e) => mixed.results.slice(0, 20).includes(e.targetId)));
});

test("a short branch can free one suffix of space, never merely dip under the threshold", () => {
  const { event } = fixture([1000, 1000, 2000]);
  assert.equal(plan(event, 12100, 12000, 1500, 10).length, 2);
  assert.equal(plan(event, 13500, 12000, 1500, 10).length, 0);
});
