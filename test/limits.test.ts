import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateTokens, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { setup, assistant, call, text, high, done } from "./support.ts";

const largeResult =
  (size: number): ExtensionFactory =>
  (pi) => {
    pi.registerTool({
      name: "giant",
      label: "Extra input",
      description: "Oversize parallel input",
      parameters: Type.Object({}),
      async execute() {
        return { content: text("v".repeat(size)), details: {} };
      },
    });
  };
const giant = largeResult(18000);
function turn() {
  // Approximate the fixture input, including its 5,404-token old report.
  return assistant([call("edit", "working_context", { working: "n".repeat(6500) }), call("t", "giant")], 6200);
}

for (const virtual of [0, 500000])
  test(`a ${virtual}-token virtual selection honors the physical 8192 limit`, async (t) => {
    const { sm, session, sent } = await setup(t, [turn(), done(), done()], { extensions: [giant], virtual });
    await session.prompt("Help the routed model.");
    assert.equal(session.routedModel?.model.contextWindow, 8192);
    assert(!sm.getBranch().some((e) => e.type === "compaction" && e.fromHook));
    assert.equal(sent.length, 2);
    const size = sent[1].reduce((n, m) => n + estimateTokens(m), 0);
    assert(size <= 8192, `estimate ${size} above physical window`);
    assert(sm.getBranch().some((e) => e.type === "context_edit"));
  });

test("an oversize virtual checkpoint leaves evidence for Pi when pruning cannot free a recent suffix", async (t) => {
  const { sm, session } = await setup(t, [turn(), done(), done(), done()], {
    extensions: [largeResult(20000)],
    virtual: 500000,
  });
  await session.prompt("Help the routed model.");
  assert.equal(session.routedModel?.model.contextWindow, 8192);
  assert(!sm.getBranch().some((e) => e.type === "context_edit" || (e.type === "compaction" && e.fromHook)));
  assert(sm.getBranch().some((e) => e.type === "compaction" && !e.fromHook));
});

test("boundaries use the current selection even if a tool switched the model mid-turn", async (t) => {
  const switcher: ExtensionFactory = (pi) => {
    pi.on("tool_result", async (e) => {
      if (e.toolName === "working_context")
        await session.setModel({ ...session.model!, id: "smaller", contextWindow: 8192 });
    });
  };
  const { sm, session } = await setup(t, [turn(), done(), done()], { extensions: [giant, switcher] });
  await session.prompt("Switch and checkpoint.");
  assert.equal(session.model?.contextWindow, 8192);
  assert(!sm.getBranch().some((e) => e.type === "compaction" && e.fromHook));
});

test("disabling auto-compaction during a tool cancels archival", async (t) => {
  const switcher: ExtensionFactory = (pi) => {
    pi.on("tool_result", () => {
      session.setAutoCompactionEnabled(false);
    });
  };
  const { session, sm } = await setup(t, [high(), done()], { extensions: [switcher] });
  await session.prompt("Switch.");
  assert(!session.autoCompactionEnabled);
  assert(!sm.getBranch().some((e) => e.type === "context_edit" || e.type === "compaction"));
});

for (const carryLast of [true, false])
  test(`use final tool sizes even with another message_end transform (last=${carryLast})`, async (t) => {
    const shortener: ExtensionFactory = (pi) => {
      pi.on("message_end", (e) => {
        if (e.message.role === "toolResult")
          return { message: { ...e.message, content: text("x".repeat(1250)) } };
      });
    };
    const { session, sm, sent } = await setup(t, [high(), done()], { extensions: [shortener], carryLast });
    await session.prompt("Use final size.");
    assert.equal(sent.length, 2);
    assert.match(JSON.stringify(sent[1]), /EVIDENCE/);
    assert(!sm.getBranch().some((e) => e.type === "context_edit" || e.type === "compaction"));
  });

test("an attached image counts against the startup meter budget", async (t) => {
  const { sm, session } = await setup(t, [done()]);
  sm.appendMessage(assistant(text("Previous"), 10770));
  await session.prompt("See", {
    images: [
      {
        type: "image",
        mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
      },
    ],
  });
  assert(!sm.getBranch().some((e) => e.type === "custom_message" && e.customType === "pi-carry:meter:v1"));
});

test("pressure reminder does not push a 11997-token turn over budget", async (t) => {
  const { session, sm, sent } = await setup(t, [
    assistant([call("one", "fetch_report")], 11084),
    done(),
    done(),
  ]);
  await session.prompt("Near limit");
  assert.equal(sent.length, 2);
  assert(!sm.getBranch().some((e) => e.type === "context_edit" || e.type === "compaction"));
});
