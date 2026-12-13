import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createCodemodeExtension,
  SessionManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { recall } from "../src/recall.ts";
import { setup, assistant, call, text, high, done } from "./support.ts";

test("provider sees a paired archive marker, fresh output, and no unnecessary summary; reopen keeps it", async (t) => {
  const { sm, session, sent, ref, dir } = await setup(t, [high(), done()], { file: true });
  await session.prompt("Continue.");
  assert.equal(sent.length, 2);
  assert.match(JSON.stringify(sent[0]), /EVIDENCE 02198/);
  const result = sent[1].find((m) => m.role === "toolResult" && m.toolCallId === "archive");
  assert.match(JSON.stringify(result), new RegExp(ref));
  assert.doesNotMatch(JSON.stringify(sent[1]), /EVIDENCE 02198/);
  assert.match(JSON.stringify(sent[1]), /NEW_RESULT/);
  assert.equal(sm.getBranch().filter((e) => e.type === "context_edit").length, 1);
  assert.equal(session.extensionRunner.hasHandlers("turn_end"), false);
  const reopened = SessionManager.open(sm.getSessionFile()!, dir);
  assert.deepEqual(
    reopened.buildSessionContext().messages,
    JSON.parse(JSON.stringify(sm.buildSessionContext().messages)),
  );
  assert.match(JSON.stringify(await recall(reopened, { ref })), /EVIDENCE 02198/);
  const leaf = reopened.getLeafId()!;
  const sibling = reopened.appendCustomMessageEntry("report", "Other branch", false);
  const fork = SessionManager.open(reopened.createBranchedSession(leaf)!, dir);
  assert.match(JSON.stringify(await recall(fork, { ref })), /EVIDENCE 02198/);
  await assert.rejects(recall(fork, { ref: sibling }), /No visible entry/);
});

test("automatic elision leaves other boundary proposals intact and runs again on a later turn", async (t) => {
  const companion: ExtensionFactory = (pi) => {
    pi.on("turn_end", (e) => ({
      entries: [...e.entries, { type: "custom", customType: "test:flag", data: true }],
    }));
  };
  const { session, sm, sent } = await setup(
    t,
    [high(), assistant([call("fresh2", "fetch_report")], 11500), done()],
    { extensions: [companion] },
  );
  await session.prompt("Continue.");
  assert.equal(sent.length, 3);
  assert.equal(sm.getBranch().filter((e) => e.type === "custom" && e.customType === "test:flag").length, 3);
  assert.equal(sm.getBranch().filter((e) => e.type === "context_edit").length, 2);
  assert.match(
    JSON.stringify(sent[2].find((m) => m.role === "toolResult" && m.toolCallId === "fresh")),
    /carry_recall/,
  );
});

test("a stock SDK reload can recover an existing archive with no external index", async (t) => {
  const replies = [high(), done()];
  const { session, ref, sent } = await setup(t, replies);
  await session.prompt("Use the report");
  assert.doesNotMatch(JSON.stringify(sent[1]), /EVIDENCE 02198/);
  await session.reload();
  replies.push(assistant([call("recover", "carry_recall", { ref })]), done());
  await session.prompt("Recover the original");
  assert.equal(sent.length, 4);
  assert.doesNotMatch(JSON.stringify(sent[2]), /EVIDENCE 02198/);
  assert.match(JSON.stringify(sent[3]), /EVIDENCE 02198/);
});

test("automatic behavior obeys Pi disabled, and no pressure means no change", async (t) => {
  for (const enabled of [false, true]) {
    const { sm, session, sent } = await setup(
      t,
      [enabled ? assistant([call("fresh", "fetch_report")]) : high(), done()],
      { enabled },
    );
    await session.prompt("Check");
    assert.equal(sent.length, 2);
    assert.match(JSON.stringify(sent[1]), /EVIDENCE 02198/);
    assert.ok(!sm.getBranch().some((e) => e.type === "context_edit" || e.type === "compaction"));
  }
});

test("checkpoint preserves its issuing turn and parallel results without a maintenance request", async (t) => {
  const { sm, session, sent } = await setup(t, [
    assistant([
      call("note", "working_context", { working: "Working state 31" }),
      call("other", "fetch_report"),
    ]),
    done(),
  ]);
  await session.prompt("Prepare a checkpoint");
  const cut = sm.getBranch().find((e) => e.type === "compaction");
  assert.ok(cut && cut.summary.includes("Working state 31"));
  const kept = sm.getEntry(cut.firstKeptEntryId!);
  assert(kept?.type === "message" && kept.message.role === "user");
  assert(sent[1].some((m) => m.role === "user" && JSON.stringify(m.content).includes("Prepare a checkpoint")));
  assert.equal(sent.length, 2);
  assert.doesNotMatch(JSON.stringify(sent[1]), /EVIDENCE 02198/);
  assert.match(JSON.stringify(sent[1]), /NEW_RESULT/);
  assert.equal(sent[1].filter((m) => m.role === "toolResult").length, 2);
  assert.match(JSON.stringify(await recall(sm, { role: "user" })), /Keep the build private/);
});

test("checkpoint keeps the immediate response contract after reopening and does not copy it into a summary", async (t) => {
  const { sm, session, sent, dir } = await setup(
    t,
    [assistant([call("note", "working_context", { working: "Prior answer: Linwood. Paused." })]), done()],
    { file: true },
  );
  const request = 'After saving, confirm with {"saved":true} rather than the previous answer.';
  await session.prompt(request);
  const reopened = SessionManager.open(sm.getSessionFile()!, dir);
  const cut = reopened.getBranch().find((e) => e.type === "compaction");
  assert(cut && !cut.summary.includes("confirm with"));
  for (const messages of [sent[1], reopened.buildSessionContext().messages]) {
    assert.equal(
      messages.filter((m) => m.role === "user" && JSON.stringify(m.content).includes("confirm with")).length,
      1,
    );
  }
});

test("a mid-run checkpoint can shed tool output while pointing back to the exact user request", async (t) => {
  const { sm, session, sent } = await setup(t, [
    assistant([call("report", "fetch_report")]),
    assistant([call("note", "working_context", { working: "We have a report." })]),
    done(),
  ]);
  await session.prompt("Give the total in euros.");
  const user = sm.getBranch().findLast((e) => e.type === "message" && e.message.role === "user");
  const cut = sm.getBranch().find((e) => e.type === "compaction");
  assert(user && cut && cut.summary.includes(user.id));
  assert.doesNotMatch(JSON.stringify(sent[2]), /NEW_RESULT|EVIDENCE/);
  assert.match(JSON.stringify(await recall(sm, { ref: user.id })), /total in euros/);
});

test("stock Pi with just Carry: checkpoint, then direct recovery from a fileless session", async (t) => {
  const replies = [assistant([call("note", "working_context", { working: "Review the request." })])];
  const { session, ref, sent } = await setup(t, replies, { noReport: true });
  assert.deepEqual(session.getActiveToolNames().sort(), ["carry_recall", "working_context"]);
  replies.push(assistant([call("find", "carry_recall", { ref })]), done());
  await session.prompt("Checkpoint");
  assert.equal(sent.length, 3);
  assert.doesNotMatch(JSON.stringify(sent[1]), /EVIDENCE 02198/);
  assert.match(JSON.stringify(sent[2]), /EVIDENCE 02198/);
});

test("Code Mode can call the registered tools; a failed enclosing script cannot commit a checkpoint", async (t) => {
  for (const fail of [false, true]) {
    const code = `await tools.working_context({working: 'checkpoint by code'}); ${fail ? "throw Error('cancel');" : "return await tools.carry_recall({query:'EVIDENCE'});"}`;
    const { sm, session } = await setup(t, [assistant([call("code", "codemode", { code })]), done()], {
      extensions: [createCodemodeExtension({ mode: "on", models: false })],
    });
    session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
    await session.prompt("Use code");
    const response = sm
      .getBranch()
      .find(
        (e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "codemode",
      );
    assert.ok(response);
    assert.equal(
      sm.getBranch().some((e) => e.type === "compaction"),
      !fail,
    );
    if (!fail) assert.match(JSON.stringify(response), /EVIDENCE 02198/);
  }
});

test("when recovery is unavailable, Pi retains control and generates its native summary", async (t) => {
  const { sm, session } = await setup(t, [high(), assistant(text("NATIVE FALLBACK")), done()], {
    recall: false,
  });
  await session.prompt("Continue.");
  assert.ok(!sm.getBranch().some((e) => e.type === "context_edit"));
  const cut = sm.getBranch().find((e) => e.type === "compaction");
  assert.ok(cut && !cut.fromHook && cut.summary.includes("NATIVE FALLBACK"));
});

test("a checkpoint cannot strand an oversized parallel result above the native threshold", async (t) => {
  const payload: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "giant",
      label: "Data",
      description: "Return data",
      parameters: Type.Object({}),
      async execute() {
        return { content: text("z".repeat(43800)), details: {} };
      },
    });
  };
  const turn = assistant(
    [call("one", "working_context", { working: "n".repeat(7200) }), call("two", "giant")],
    7800,
  );
  const { sm, session } = await setup(t, [turn, assistant(text("Native")), done()], { extensions: [payload] });
  await session.prompt("Review.");
  const cuts = sm.getBranch().filter((e) => e.type === "compaction");
  assert.ok(cuts.length > 0);
  assert.ok(cuts.every((e) => !e.fromHook));
  assert.ok(!sm.getBranch().some((e) => e.type === "context_edit"));
});

test("a prior boundary edit wins, without deleting other drafts or leaking the old target", async (t) => {
  const competing: ExtensionFactory = (pi) => {
    pi.on("turn_end", (e) => {
      const target = e.context.contextEntries.find((row) =>
        row.messages.some((m) => m.role === "toolResult" && m.toolCallId === "archive"),
      );
      if (!target || e.turnIndex !== 0) return;
      return {
        entries: [
          ...e.entries,
          { type: "context_edit", targetId: target.sourceEntry.id, replacement: { content: text("REDACTED") } },
        ],
      };
    });
  };
  const { session, sm, sent, ref } = await setup(t, [high(), done()], {
    extensions: [competing],
    carryLast: true,
  });
  await session.prompt("Read");
  assert.match(JSON.stringify(sent[1]), /REDACTED/);
  assert.equal(sm.getBranch().filter((e) => e.type === "context_edit").length, 1);
  await assert.rejects(recall(sm, { ref }), /No visible entry/);
});

test("abort during the checkpoint tool leaves no pending cut", async (t) => {
  const cancel: ExtensionFactory = (pi) => {
    pi.on("tool_result", (e, ctx) => {
      if (e.toolName === "working_context") ctx.abort();
    });
  };
  const { sm, session } = await setup(
    t,
    [assistant([call("cancel", "working_context", { working: "Canceled" })]), done()],
    { extensions: [cancel] },
  );
  await session.prompt("Cancel me");
  await session.prompt("Resume");
  assert.ok(!sm.getBranch().some((e) => e.type === "compaction"));
  assert.equal(session.extensionRunner.hasHandlers("turn_end"), false);
});

test("a failed model checkpoint does not carry into the next prompt", async (t) => {
  const override: ExtensionFactory = (pi) => {
    pi.on("tool_result", (e) => {
      if (e.toolName === "working_context") return { isError: true, content: text("Canceled") };
    });
  };
  const { sm, session } = await setup(
    t,
    [assistant([call("cancel", "working_context", { working: "Do not save" })]), done(), done()],
    { extensions: [override] },
  );
  await session.prompt("Record");
  await session.prompt("Next prompt");
  assert.ok(!sm.getBranch().some((e) => e.type === "compaction"));
  assert.equal(session.extensionRunner.hasHandlers("turn_end"), false);
});
