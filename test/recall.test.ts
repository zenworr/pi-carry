import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { recall } from "../src/recall.ts";

const text = (value: string) => [{ type: "text" as const, text: value }];
const read = async (...args: Parameters<typeof recall>) => {
  const result = await recall(...args);
  const first = result.content[0];
  assert.ok(first.type === "text");
  return JSON.parse(first.text);
};

test("search is branch-local and usable before and after a checkpoint", async () => {
  const sm = SessionManager.inMemory();
  const ref = sm.appendMessage({ role: "user", timestamp: 0, content: "Keep the receipt" });
  const other = sm.appendCustomMessageEntry("reports", "SIBLING RECEIPT", false);
  sm.branch(ref);
  const here = sm.appendCustomMessageEntry("reports", "RECEIPT-123", false, { secret: "PRIVATE" });
  sm.appendCompaction("Starting over", null, 8000);
  const rows = (await read(sm, { query: "RECEIPT" })).results;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ref, here);
  assert.equal(rows[0].role, "custom");
  assert.equal((await read(sm, { role: "user" })).results[0].ref, ref);
  assert.equal((await read(sm, { query: "PRIVATE" })).results.length, 0);
  await assert.rejects(recall(sm, { ref: other }), /No visible entry/);
  sm.branch(other);
  assert.equal((await read(sm, { ref: other })).text, "SIBLING RECEIPT");
  await assert.rejects(recall(sm, { ref: here }));
});

test("excluded shell, system, omissions, edited targets and private tool metadata never return", async () => {
  const sm = SessionManager.inMemory();
  const shell = {
    role: "bashExecution" as const,
    timestamp: 0,
    exitCode: 0,
    cancelled: false,
    truncated: false,
  };
  const visible = sm.appendMessage({ ...shell, command: "echo OK", output: "OK" });
  const privateShell = sm.appendMessage({
    ...shell,
    command: "PRIVATE_CMD",
    output: "PRIVATE_OUT",
    excludeFromContext: true,
  });
  const system = sm.appendMessage({ role: "system", content: "PRIVATE_SYSTEM", timestamp: 0 });
  const removed = sm.appendMessage({ role: "user", content: "PRIVATE_REQUEST", timestamp: 0 });
  const edited = sm.appendCustomMessageEntry("test", "PRIVATE_EDITED", true);
  const tool = sm.appendMessage({
    role: "toolResult",
    content: text("Visible error"),
    isError: true,
    timestamp: 0,
    toolName: "report",
    toolCallId: "tool",
    details: { secret: "PRIVATE_DETAILS" },
  });
  sm.appendContextEdit(removed, null);
  sm.appendContextEdit(edited, { content: "Replacement" });
  sm.appendCompaction("After edits", null, 200);
  for (const ref of [privateShell, system, removed, edited]) await assert.rejects(recall(sm, { ref }));
  assert.equal((await read(sm, { query: "PRIVATE" })).results.length, 0);
  assert.doesNotMatch(JSON.stringify(await read(sm, {})), /PRIVATE/);
  assert.equal((await read(sm, { ref: visible })).text, "echo OK\nOK");
  assert.equal((await read(sm, { ref: tool })).failed, true);
});

test("pages multi-block payloads, searches past chunk edges and retrieves images only on demand", async () => {
  const sm = SessionManager.inMemory();
  const long = "x".repeat(65534) + "KEYWORD" + "y".repeat(7500);
  const image = { type: "image" as const, mimeType: "image/png", data: "AAAA" };
  const ref = sm.appendMessage({
    role: "toolResult",
    content: [...text("prefix"), image, ...text(long), ...text("end")],
    isError: false,
    timestamp: 0,
    toolName: "read",
    toolCallId: "id",
  });
  const entry = (await read(sm, { query: "KEYWORD" })).results[0];
  assert.equal(entry.images, 1);
  assert.match(entry.text, /KEYWORD/);
  let value = "",
    offset = 0;
  do {
    const page = await read(sm, { ref, offset });
    value += page.text;
    offset = page.next;
  } while (offset);
  assert.equal(value, `prefix\n${long}\nend`);
  assert.deepEqual((await recall(sm, { ref, image: 0 })).content, [image]);
  await assert.rejects(recall(sm, { ref, image: 1 }), /No such image/);
  await assert.rejects(recall(sm, { image: 0 }), /Specify a ref/);
});

test("search paginates newest first and honors cancellation", async () => {
  const sm = SessionManager.inMemory();
  for (let n = 0; n < 30; n++) sm.appendMessage({ role: "user", timestamp: n, content: `sequence ${n}` });
  const first = await read(sm, { query: "sequence" });
  assert.equal(first.results[0].text, "sequence 29");
  sm.appendMessage({ role: "user", timestamp: 31, content: "sequence 31" });
  const second = await read(sm, { before: first.before, role: "user" });
  assert.equal(second.results[0].text, "sequence 17");
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(recall(sm, {}, abort.signal), /abort/i);
});

test("ignore historical null contents, never expose a concurrently omitted target", async () => {
  const sm = SessionManager.inMemory();
  const ref = sm.appendMessage({ role: "user", timestamp: 0, content: "Old request" });
  sm.appendMessage({ role: "user", timestamp: 1, content: null as unknown as string });
  assert.equal((await read(sm, { query: "request" })).results[0].ref, ref);
  const original = sm.getEntry.bind(sm);
  let changed = false;
  sm.getEntry = (id) => {
    const e = original(id);
    if (!changed && id === ref) {
      changed = true;
      sm.appendContextEdit(ref, null);
    }
    return e;
  };
  await assert.rejects(recall(sm, { query: "request" }), /changed during lookup/);
  assert.equal((await read(sm, { query: "request" })).results.length, 0);
});

test("a lookup fails closed if navigation changes the active path", async () => {
  const sm = SessionManager.inMemory();
  const base = sm.appendMessage({ role: "user", timestamp: 0, content: "Start" });
  const ref = sm.appendMessage({ role: "user", timestamp: 1, content: "A only" });
  const original = sm.getEntry.bind(sm);
  sm.getEntry = (id) => {
    if (id === ref) sm.branch(base);
    return original(id);
  };
  await assert.rejects(recall(sm, { ref }), /changed during lookup/);
});
