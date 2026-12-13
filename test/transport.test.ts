import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { assistant, call, done, high, setup, text } from "./support.ts";

// Probe the pinned SDK's real request-time estimator, not a local substitute.
// This deep test import is deliberately not used by the extension itself.
const { clampMaxTokensToContext } = await import(
  new URL("./api/simple-options.js", import.meta.resolve("@earendil-works/pi-ai")).href
);

// The SDK's session estimator uses 4 chars/token, but the transport's
// fallback is 3.5. Clearing usage unconditionally can make things worse.
for (const method of ["manual", "automatic"])
  test(method + " partial cut keeps the more generous measured allowance", async (t) => {
    const replies: ReturnType<typeof assistant>[] = [];
    const { sm, session, sent, ref } = await setup(t, replies, {
      budget: { window: 500000, reserve: 16384, keep: 300 },
    });
    const block =
      method === "manual"
        ? call("save", "working_context", { edits: [{ ref, text: "Summary" }] })
        : call("fetch", "fetch_report");
    const size = method === "manual" ? 450000 : 484000;
    replies.push({ ...assistant([block], size), timestamp: Date.now() + 1000 }, done());
    await session.prompt("Keep this source unchanged: " + "a".repeat(1770000));
    assert(sm.getBranch().some((e) => e.type === "context_edit" && e.targetId === ref));
    assert.equal(sent.length, 2);
    const last = sent[1].findLast((m) => m.role === "assistant");
    const room = clampMaxTokensToContext({ contextWindow: 500000 }, { messages: sent[1] }, 128000);
    assert(room > 4000, "Avoided a one-token ceiling: " + room);
    assert(last?.role === "assistant" && last.usage.input === size);
  });

const outputRoom = (messages: unknown[]) =>
  clampMaxTokensToContext({ contextWindow: 14000 }, { messages }, 5000);

test("after pruning, pi-ai budgets the edited request, not the pre-edit prefix plus the new report", async (t) => {
  const later = Date.now() + 1000;
  const { sm, session, sent, dir } = await setup(
    t,
    [{ ...high(), timestamp: later }, { ...done(), timestamp: later + 1 }, done()],
    { file: true },
  );
  await session.prompt("Make room");
  const edited = sent[1];
  assert.match(JSON.stringify(edited), /Archived tool output/);
  assert(outputRoom(edited) > 4000, `stale prefix left ${outputRoom(edited)} output tokens`);
  const original = sm
    .getBranch()
    .find((e) => e.type === "message" && e.message.role === "assistant" && e.message.usage.input === 11600);
  assert(original?.type === "message");
  const disk = SessionManager.open(sm.getSessionFile()!, dir).getEntry(original.id);
  assert(disk?.type === "message" && disk.message.role === "assistant");
  assert.equal(disk.message.usage.totalTokens, 11610);
  await session.prompt("Fresh usage");
  const next = sent[2].findLast((m) => m.role === "assistant");
  assert(next?.role === "assistant" && next.usage.totalTokens === 210);
});

test("model-directed edits drop stale transport sizing, not historical accounting", async (t) => {
  const replies: ReturnType<typeof assistant>[] = [];
  const { sm, session, ref, sent } = await setup(t, replies);
  replies.push(
    {
      ...assistant([call("edit", "working_context", { edits: [{ ref, text: "Report checked." }] })], 11500),
      timestamp: Date.now() + 1000,
    },
    done(),
  );
  await session.prompt("Edit report");
  assert(outputRoom(sent[1]) > 4000);
  assert(
    sm
      .getBranch()
      .some((e) => e.type === "message" && e.message.role === "assistant" && e.message.usage.input === 11500),
  );
  assert.match(JSON.stringify(sent[1]), /Report checked/);
});

test("unrelated context edits and ordinary turns do not change provider sizing metadata", async (t) => {
  const { sm, session, sent, ref } = await setup(t, [assistant([call("load", "fetch_report")], 3000), done()]);
  sm.appendContextEdit(ref, { content: text("External replacement") });
  await session.prompt("Continue");
  for (const [i, usage] of [210, 3010].entries()) {
    const last = sent[i].findLast((m) => m.role === "assistant");
    assert(last?.role === "assistant");
    assert.equal(last.usage.totalTokens, usage);
  }
});
