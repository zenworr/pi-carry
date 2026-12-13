// Offline synthetic Pi 1.10 projection, validation and commit cost. No provider or disk session.
import { strict as assert } from "node:assert";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { SessionManager, convertToLlm } from "@earendil-works/pi-coding-agent";
import { recall } from "../src/recall.ts";
const { plan } = await import(process.argv[2] ? pathToFileURL(process.argv[2]).href : "../src/plan.ts");
const text = (text) => [{ type: "text", text }];
const timed = (start) => Math.round((performance.now() - start) * 10) / 10;
function make(background, count, size) {
  const sm = SessionManager.inMemory();
  for (let i = 0; i < background; i++) sm.appendCustomEntry("status", i);
  sm.appendCompaction("Prior work", null, 0);
  for (let n = 0; n < count; n++) {
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: String(n), name: "read", arguments: {} }],
      timestamp: n,
    });
    sm.appendMessage({
      role: "toolResult",
      content: text("X".repeat(size)),
      timestamp: n,
      toolCallId: String(n),
      toolName: "read",
      isError: false,
    });
  }
  const messageEntryId = sm.appendMessage({ role: "assistant", content: text("Done."), timestamp: count });
  return { sm, messageEntryId };
}
function run(background, count, size) {
  const { sm, messageEntryId } = make(background, count, size);
  const start = performance.now();
  const apply = (manager, edits) => {
    for (const edit of edits) manager.appendContextEdit(edit.targetId, edit.replacement);
  };
  const preview = (edits) => {
    const manager = SessionManager.inMemory(process.cwd(), undefined, [sm.getHeader(), ...sm.getBranch()]);
    apply(manager, edits);
    const projection = manager.buildSessionProjection();
    return {
      contextEntries: projection.entries,
      contextMessages: projection.messages,
      llmMessages: convertToLlm(projection.messages),
    };
  };
  const context = preview([]);
  const planning = performance.now();
  const edits = plan({ messageEntryId, context }, 401000, 400000, 16000, sm.getBranch().length);
  const planMs = timed(planning);
  const after = preview(edits);
  apply(sm, edits);
  const committed = sm.buildSessionProjection();
  const totalMs = timed(start);
  assert.equal(after.contextMessages.length, committed.messages.length);
  console.log({ background, count, size, edits: edits.length, planMs, totalMs });
}
run(100, 4, 400000);
run(4000, 1221, 1280);
run(40000, 1221, 1280);
run(40000, 100, 15700);
const sm = SessionManager.inMemory();
const ref = sm.appendMessage({ role: "user", content: "first", timestamp: 0 });
for (let i = 0; i < 64000; i++)
  sm.appendMessage({
    role: "toolResult",
    toolName: "read",
    toolCallId: String(i),
    content: text(i + ". " + "x".repeat(1000)),
    timestamp: i,
    isError: false,
  });
for (const [n, args] of [
  [1, { query: "not present" }],
  [64, { ref: sm.getLeafId() }],
  [64, { ref }],
  [8, { query: "not present" }],
]) {
  let tick = performance.now(),
    worst = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - tick);
    tick = now;
  }, 1);
  await sleep(5);
  const start = performance.now();
  const calls = Array.from({ length: n }, () => recall(sm, args));
  const dispatchMs = timed(start);
  await Promise.all(calls);
  const wallMs = timed(start);
  await sleep(10);
  clearInterval(timer);
  console.log({
    n,
    lookup: args.query ? "miss" : args.ref === ref ? "oldest" : "newest",
    dispatchMs,
    wallMs,
    worstGapMs: Math.round(worst * 10) / 10,
  });
}
