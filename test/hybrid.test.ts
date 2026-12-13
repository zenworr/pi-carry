import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createCodemodeExtension,
  SessionManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { recall } from "../src/recall.ts";
import { METER, ownership, withReceipts } from "../src/ownership.ts";
import { setup, assistant, call, text, high, done } from "./support.ts";

const editor = (args: object, id = "change") => call(id, "working_context", args);
const edits = (s: SessionManager) => s.getBranch().filter((e) => e.type === "context_edit");
const codeMode = () => createCodemodeExtension({ mode: "on", models: false });
const code = (src: string) => assistant([call("outer/path", "codemode", { code: src })]);
function result(sm: SessionManager, id: string, error = false) {
  const row = sm
    .getBranch()
    .findLast((e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === id);
  assert.ok(row?.type === "message" && row.message.role === "toolResult");
  const body = row.message.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  assert.equal(row.message.isError, error, body.slice(0, 200));
  return body;
}

test("meter is append-only, hidden, does not cost another turn, and respects the effective per-model reserve", async (t) => {
  const { sm, session, sent } = await setup(t, [
    assistant([call("one", "fetch_report")]),
    assistant([call("inspect", "working_context", {})]),
    done(),
    done(),
  ]);
  await session.prompt("First.");
  await session.prompt("Second.");
  assert.equal(sent.length, 4);
  for (let i = 1; i < sent.length; i++) assert.deepEqual(sent[i].slice(0, sent[i - 1].length), sent[i - 1]);
  const meters = sm.getBranch().filter((e) => e.type === "custom_message" && e.customType === METER);
  assert.equal(meters.length, 2);
  assert(
    meters.every(
      (e) => e.type === "custom_message" && !e.display && JSON.stringify(e.content).includes("12000"),
    ),
  );
  const view = JSON.parse(result(sm, "inspect"));
  assert.equal(view.capacity, 12000);
  assert.equal(view.automatic, true);
  assert.equal(view.entries[0].tool, "fetch_report");
  assert(view.entries[0].editable);
  assert.doesNotMatch(JSON.stringify(view), /status only/);
  assert.equal(session.extensionRunner.hasHandlers("turn_end"), false);
});

test("selective notes label the author and retain raw user, plain assistant, tool and custom text across reload, fork and native summary", async (t) => {
  const replies: ReturnType<typeof assistant>[] = [];
  const { sm, session, ref, sent, dir } = await setup(t, replies, { file: true });
  const user = sm.appendMessage({ role: "user", content: "ORIGINAL-REQUEST ".repeat(100), timestamp: 0 });
  const custom = sm.appendCustomMessageEntry("news", "ORIGINAL-DATA ".repeat(120), false, {
    internal: "INTERNAL",
  });
  const prior = sm.appendMessage(assistant(text("ORIGINAL-REPLY ".repeat(100))));
  const targets = [user, custom, prior, ref];
  replies.push(
    assistant([
      editor({ edits: targets.map((ref, i) => ({ ref, text: i === 2 ? "" : "Short " + i })) }),
      call("peer", "fetch_report"),
    ]),
    done(),
  );
  await session.prompt("Keep this.");
  assert.equal(edits(sm).length, 4);
  assert.equal(sent.length, 2);
  const visible = sent[1].map((m) => JSON.stringify(m.content)).join(" ");
  assert.match(visible, /Assistant note about user; not the original/);
  assert.match(visible, /Assistant note about custom; not the original/);
  assert.match(visible, /Body omitted by assistant/);
  assert.match(visible, /NEW_RESULT/);
  assert.match(visible, /Keep this/);
  assert.doesNotMatch(visible, /ORIGINAL-|EVIDENCE 02198/);
  for (const e of edits(sm)) assert.equal(ownership(e, sm.getEntry(e.parentId!)), "manual");
  await session.reload();
  replies.push(assistant([call("recover", "carry_recall", { refs: targets })]), done());
  await session.prompt("Cite all four.");
  const data = result(sm, "recover");
  for (const key of ["ORIGINAL-REPLY", "ORIGINAL-DATA", "ORIGINAL-REQUEST", "EVIDENCE 02198"])
    assert.ok(data.includes(key));
  assert.doesNotMatch(data, /INTERNAL/);
  sm.appendCompaction("Native history", null, 12000);
  const fork = SessionManager.open(sm.createBranchedSession(sm.getLeafId()!)!, dir);
  for (const id of targets) assert.match(JSON.stringify(await recall(fork, { ref: id })), /ORIGINAL-|EVIDENCE/);
  sm.appendContextEdit(user, null);
  await assert.rejects(recall(sm, { ref: user }));
  assert.match(JSON.stringify(await recall(fork, { ref: user })), /ORIGINAL-REQUEST/);
});

test("a copied marker, a mismatched receipt or any foreign edit cannot unhide an original", async (t) => {
  const { sm, session, ref } = await setup(t, [high(), done()]);
  await session.prompt("Continue.");
  const edit = edits(sm)[0];
  const receipt = sm.getEntry(edit.parentId!);
  assert(receipt?.type === "custom");
  const here = sm.getLeafId()!;
  for (const bad of ["alone", "mismatch", "gap", "malformed", "overwritten"]) {
    sm.branch(here);
    if (bad === "mismatch" || bad === "gap") sm.appendCustomEntry(receipt.customType, receipt.data);
    if (bad === "malformed") sm.appendCustomEntry(receipt.customType, null);
    if (bad === "gap") sm.appendCustomEntry("other", {});
    sm.appendContextEdit(ref, bad === "mismatch" ? { content: "replacement" } : edit.replacement);
    if (bad === "overwritten") {
      sm.appendCustomEntry(receipt.customType, receipt.data);
      sm.appendContextEdit(ref, edit.replacement);
    }
    await assert.rejects(recall(sm, { ref }), /No visible/);
    assert.doesNotMatch(JSON.stringify(await recall(sm, { refs: [ref] })), /EVIDENCE/);
    assert.doesNotMatch(JSON.stringify(await recall(sm, { query: "EVIDENCE" })), /EVIDENCE/);
  }
  sm.branch(here);
  assert.match(JSON.stringify(await recall(sm, { ref })), /EVIDENCE/);
});

test("Code Mode can use structured inspection and batch retrieval, then edit without losing pairing", async (t) => {
  const script = `const ctx=await tools.working_context({});
    const item=ctx.entries.find(e=>e.editable&&e.tool==='fetch_report');
    const evidence=await tools.carry_recall({refs:[item.ref],length:16});
    if(!evidence.results[0].text.includes('02198'))throw Error('Missing evidence');
    return await tools.working_context({edits:[{ref:item.ref,text:'Report compressed'}]});`;
  const { sm, session, sent } = await setup(t, [code(script), done()], { extensions: [codeMode()] });
  session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
  await session.prompt("Use a script.");
  assert.match(result(sm, "outer/path"), /proposed/);
  assert.equal(edits(sm).length, 1);
  const archive = sent[1].find((m) => m.role === "toolResult" && m.toolCallId === "archive");
  assert.match(JSON.stringify(archive), /Report compressed/);
  assert.doesNotMatch(JSON.stringify(archive), /EVIDENCE/);
});

for (const mode of ["nested tool error", "enclosing error", "caught intermediate error", "success"]) {
  test(`nested checkpoint: ${mode}`, async (t) => {
    const ext: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: "container",
        label: "Container",
        parameters: Type.Object({}),
        description: "Runs a nested tool",
        async execute(_id, _args, _signal, _update, ctx) {
          await ctx.executeTool("working_context", { working: "Save method B" });
          if (mode === "caught intermediate error") throw Error("Lost wrapper");
          return { content: text("OK"), details: {} };
        },
      });
      pi.on("tool_result", (e) => {
        if (mode === "nested tool error" && e.toolName === "working_context")
          return { isError: true, content: text("rejected") };
      });
    };
    const script = `try{await tools.container({})}catch{};${mode === "enclosing error" ? "throw Error('lost script')" : "return 'done'"}`;
    const { sm, session } = await setup(t, [code(script), done()], { extensions: [ext, codeMode()] });
    session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
    await session.prompt("Attempt checkpoint.");
    result(sm, "outer/path", mode === "enclosing error");
    assert.equal(
      sm.getBranch().filter((e) => e.type === "compaction" && e.fromHook).length,
      mode === "success" ? 1 : 0,
    );
  });
}

test("the editor rejects duplicate, misplaced, foreign, paired and nonshrinking edits as a whole", async (t) => {
  const replies: ReturnType<typeof assistant>[] = [];
  const { sm, session, ref } = await setup(t, replies);
  const paired = sm.getBranch().find((e) => e.type === "message" && e.message.role === "assistant")!.id;
  const secret = sm.appendCustomMessageEntry("data", "SECRET".repeat(200), true);
  sm.appendContextEdit(secret, { content: "replaced" });
  const sys = sm.appendMessage({ role: "system", content: "Hidden", timestamp: 2 });
  const edit = (ref: string) => ({ ref, text: "" });
  const batch = [
    ...[paired, secret, sys, ref, "missing"].map((id) => ({ edits: [edit(ref), edit(id)] })),
    { edits: [{ ref, text: "x".repeat(23000) }] },
    { edits: [edit(ref)], working: "cannot mix" },
    { working: "  " },
  ];
  for (const [i, args] of batch.entries()) replies.push(assistant([editor(args, "bad" + i)]));
  replies.push(done());
  await session.prompt("Invalid changes");
  for (let i = 0; i < batch.length; i++) result(sm, "bad" + i, true);
  assert.deepEqual(
    edits(sm).map((e) => e.targetId),
    [secret],
  );
  assert(!sm.getBranch().some((e) => e.type === "compaction"));
});

test("at most one proposal for a parallel pair survives, never two checkpoints or a delayed edit", async (t) => {
  const { sm, session } = await setup(t, [
    assistant([editor({ working: "First" }, "a"), editor({ working: "Second" }, "b")]),
    done(),
    done(),
  ]);
  await session.prompt("Keep working");
  await session.prompt("No additional cut");
  assert.equal(sm.getBranch().filter((e) => e.type === "compaction").length, 1);
  assert.equal(
    sm.getBranch().filter((e) => e.type === "message" && e.message.role === "toolResult" && e.message.isError)
      .length,
    1,
  );
});

test("checkpoint keeps a steering correction and points to the earlier request behind a tool result", async (t) => {
  const steering: ExtensionFactory = (pi) => {
    pi.on("tool_result", async (e) => {
      if (e.toolName === "fetch_report") await pi.sendUserMessage("Use EUR, not USD.", { deliverAs: "steer" });
    });
  };
  const { sm, session, sent } = await setup(
    t,
    [
      assistant([call("load", "fetch_report")]),
      assistant([editor({ working: "Ready to reconcile." })]),
      done(),
    ],
    { extensions: [steering] },
  );
  await session.prompt("Reconcile the April report in USD.");
  const original = sm
    .getBranch()
    .find(
      (e) =>
        e.type === "message" &&
        e.message.role === "user" &&
        JSON.stringify(e.message.content).includes("April"),
    );
  const cut = sm.getBranch().find((e) => e.type === "compaction");
  assert(original && cut && cut.summary.includes(original.id));
  assert(!cut.summary.includes("EUR"));
  assert(
    sent.at(-1)?.some((m) => m.role === "user" && JSON.stringify(m.content).includes("Use EUR, not USD.")),
  );
  assert.doesNotMatch(JSON.stringify(sent.at(-1)), /April|EVIDENCE/);
});

test("checkpoint includes the queued steering budget; a too-large note cannot defeat Pi recovery", async (t) => {
  const steering: ExtensionFactory = (pi) => {
    pi.on("tool_result", async (e) => {
      if (e.toolName === "working_context")
        await pi.sendUserMessage("STEER " + "x".repeat(38600), { deliverAs: "steer" });
    });
  };
  const { sm, session, sent } = await setup(
    t,
    [assistant([editor({ working: "a".repeat(6000) })]), done(), done()],
    { extensions: [steering] },
  );
  await session.prompt("Checkpoint");
  assert(!sm.getBranch().some((e) => e.type === "compaction" && e.fromHook));
  assert(sent.some((a) => a.some((m) => JSON.stringify(m.content).includes("STEER"))));
});

for (const blockImages of [false, true])
  test(`Code Mode receives only an explicit permitted image; blockImages=${blockImages}`, async (t) => {
    const replies: ReturnType<typeof assistant>[] = [];
    const { sm, session } = await setup(t, replies, { extensions: [codeMode()], blockImages });
    const ref = sm.appendCustomMessageEntry(
      "report",
      [{ type: "image", mimeType: "image/png", data: "QUJD" }],
      false,
    );
    const script = `const image=await tools.carry_recall({ref:${JSON.stringify(ref)},image:0});return image.data;`;
    replies.push(code(script), done());
    session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
    await session.prompt("Get original");
    if (blockImages) assert.match(result(sm, "outer/path", true), /disabled/);
    else assert.match(result(sm, "outer/path"), /QUJD/);
  });

test("old summaries and oversized outputs remain readable without any legacy plugin, without bypassing foreign omissions", async (t) => {
  const { sm, session, ref, sent } = await setup(t, [done()], { file: true });
  const secret = sm.appendCustomMessageEntry("foreign", "NEVER SHOW", false);
  sm.appendContextEdit(secret, null);
  const entry = sm.getEntry(ref)!;
  sm.appendCompaction(
    "Historical summary. Use an obsolete reference #5.",
    entry.parentId,
    8600,
    { version: 2, private: "NEVER SHOW" },
    true,
  );
  await session.reload();
  await session.prompt("Check historical state");
  assert.match(JSON.stringify(sent[0]), /Historical summary/);
  assert.doesNotMatch(JSON.stringify(sent[0]), /NEVER SHOW/);
  assert.match(JSON.stringify(await recall(sm, { query: "EVIDENCE" })), /02198/);
  assert.doesNotMatch(JSON.stringify(await recall(sm, {})), /NEVER SHOW/);
  assert.equal(session.getActiveToolNames().includes("recall"), false);
});

test("receipt binding includes the target and kind", () => {
  const sm = SessionManager.inMemory();
  const a = sm.appendMessage({ role: "user", timestamp: 0, content: "secret" });
  const b = sm.appendMessage({ role: "user", timestamp: 1, content: "other" });
  const [stamp, edit] = withReceipts(
    [{ type: "context_edit", targetId: a, replacement: { content: "note" } }],
    "manual",
  );
  assert(stamp.type === "custom" && edit.type === "context_edit");
  sm.appendCustomEntry(stamp.customType, stamp.data);
  sm.appendContextEdit(b, edit.replacement);
  const e = edits(sm)[0];
  assert.equal(ownership(e, sm.getEntry(e.parentId!)), undefined);
});
