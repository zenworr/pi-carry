// Offline Pi SDK integration test. Usage: node --max-old-space-size=768 scale.mjs PATH_TO_PACKAGE [--prototype]
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import {
  createAgentSession,
  DefaultResourceLoader,
  estimateTokens,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const [, , target, flag] = process.argv;
assert(target && (!flag || flag === "--prototype"), "Specify an unpacked Pi package directory [--prototype]");
const pkg = resolve(target);
assert.equal(JSON.parse(readFileSync(join(pkg, "package.json"))).name, "pi-carry");
// No network is needed, even for native summaries. Abort unexpected SDK fetch attempts.
globalThis.fetch = async () => {
  throw Error("Offline test attempted fetch");
};
const reserve = 16_384,
  keep = 20_000;
const text = (value) => [{ type: "text", text: value }];
const body = (m) => (typeof m.content === "string" ? m.content : m.content.map((b) => b.text ?? "").join("\n"));
const call = (id, name, args) => ({ type: "toolCall", id, name, arguments: args });
const recall = (id, args) => call(id, "carry_recall", args);
const report = (i) => call(`report-${i}`, "get_report", { i });
const hidden = "SECRET_not_for_model";
const row = "2026-03-18 status=processed route=west batch=123456 total=081044 actions=OK\n";
function evidence(tag, i) {
  const key = `[${tag}] evidence:${i}`;
  return `${key} begin\n${row.repeat(855)}${key} seam\n${row.repeat(60)}${key} end`;
}
function verifyPairs(messages) {
  const pending = new Map(),
    seen = new Set();
  for (const m of messages) {
    if (m.role === "toolResult") {
      assert.equal(pending.get(m.toolCallId), m.toolName, "orphan or misnamed tool result");
      pending.delete(m.toolCallId);
    } else {
      assert.equal(pending.size, 0, "unanswered tool call");
      if (m.role === "assistant")
        for (const b of m.content)
          if (b.type === "toolCall") {
            assert(!seen.has(b.id), "duplicate call ID");
            seen.add(b.id);
            pending.set(b.id, b.name);
          }
    }
  }
  assert.equal(pending.size, 0);
}

// Derive all usage from the actual messages being sent, never from a chosen high-water value.
function response(model, content, input) {
  const output = estimateTokens({ role: "assistant", content });
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
    usage: {
      input,
      output,
      totalTokens: input + output,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
    },
  };
}

async function run(tag, window, test) {
  const dir = mkdtempSync(resolve(".carry-scale-"));
  const model = { ...getBuiltinModel("openai", "gpt-4o"), contextWindow: window };
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: reserve, keepRecentTokens: keep },
    retry: { enabled: false },
    cacheWarming: "off",
  });
  const sm = SessionManager.create(dir, dir);
  // Old bookkeeping accumulates even when the visible conversation is short.
  const metadataStart = performance.now();
  const metadata = tag === "deep" ? 15_000 : 0;
  for (let i = 0; i < metadata; i++) {
    sm.appendCustomEntry("fixture", { index: i });
    if (i % 64 === 63) await tick();
  }
  const metadataMs = Math.round(performance.now() - metadataStart);
  const secret = sm.appendMessage({
    role: "bashExecution",
    command: "internal",
    output: hidden,
    exitCode: 0,
    timestamp: Date.now(),
    cancelled: false,
    truncated: false,
    excludeFromContext: true,
  });
  const redacted = sm.appendCustomMessageEntry("redacted", hidden, false);
  sm.appendContextEdit(redacted, null);
  const metrics = {
    tag,
    window,
    threshold: window - reserve,
    requests: 0,
    peakInput: 0,
    peakBeforeCut: 0,
    summaryRequests: 0,
    editBatches: 0,
  };
  if (metadata) metrics.metadataSetupMs = metadataMs;
  let session,
    script = [],
    request,
    check,
    last,
    error,
    previousCount = 0;
  const errors = [];
  try {
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      systemPromptOverride: () => "Offline scale test.",
      additionalExtensionPaths: [pkg],
      extensionFactories: [
        (pi) => {
          pi.registerTool({
            name: "get_report",
            label: "Report",
            description: "Read a synthetic report",
            parameters: Type.Object({ i: Type.Integer() }),
            async execute(_, { i }) {
              return { content: text(evidence(tag, i)), details: { private: hidden } };
            },
          });
        },
      ],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const runtime = await ModelRuntime.create({
      authPath: join(dir, "auth.json"),
      modelsPath: null,
      modelsStorePath: join(dir, "catalog"),
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    runtime.hasConfiguredAuth = () => true;
    runtime.getAuth = async () => ({ auth: { apiKey: "fixture" } });
    runtime.streamSimple = (_, ctx) => {
      const stream = createAssistantMessageEventStream(),
        messages = ctx.messages;
      const input = messages.reduce((sum, m) => sum + estimateTokens(m), 0);
      let content = text("Stopped");
      try {
        assert(Number.isFinite(input) && input > 0);
        assert(
          !messages.some((m) => body(m).includes(hidden)),
          "excluded shell, redaction or private details in model input",
        );
        if (tag.startsWith("peer-"))
          for (const m of messages) {
            for (const [, other] of body(m).matchAll(/\[(peer-\d+)\]/g))
              assert.equal(other, tag, "cross-session leak");
          }
        if (!ctx.tools?.length && !messages.some((m) => m.role === "system" && m.toolsAdded?.length)) {
          metrics.summaryRequests++;
          content = text("Native summary fixture");
        } else {
          metrics.requests++;
          metrics.peakInput = Math.max(metrics.peakInput, input);
          verifyPairs(messages);
          assert(script.length, "unexpected extra generation");
          if (request)
            assert(
              messages.some((m) => m.role === "user" && body(m).includes(request)),
              "lost latest user request",
            );
          const count = sm
            .getBranch()
            .filter((e) => e.type === "context_edit" && e.targetId !== redacted).length;
          if (count > previousCount) metrics.editBatches++;
          previousCount = count;
          check?.(messages, input, count);
          last = messages;
          content = script.shift();
        }
      } catch (e) {
        error ??= e;
      }
      const reply = response(model, content, input);
      // Give timers a chance between calls; a synchronous mock can starve the event loop by itself.
      setImmediate(() => {
        stream.push({ type: "start", partial: reply });
        stream.push({ type: "done", reason: reply.stopReason, message: reply });
        stream.end();
      });
      return stream;
    };
    ({ session } = await createAgentSession({
      cwd: dir,
      agentDir: dir,
      model,
      modelRuntime: runtime,
      resourceLoader,
      sessionManager: sm,
      settingsManager,
      noTools: "builtin",
    }));
    await session.bindExtensions({ mode: "rpc", onError: (e) => errors.push(e.error) });
    const tools = session.getActiveToolNames();
    for (const tool of ["get_report", "carry_recall", flag ? "carry_checkpoint" : "working_context"])
      assert(tools.includes(tool), `missing ${tool}`);
    async function prompt(user, turns, verify, protect = true) {
      request = protect ? user : undefined;
      script = [...turns, text("Finished")];
      check = verify;
      const start = performance.now();
      await session.prompt(user);
      if (metadata) (metrics.promptsMs ??= []).push(Math.round(performance.now() - start));
      if (error) throw error;
      assert.deepEqual(errors, []);
      assert.equal(script.length, 0, `unfinished ${tag} script`);
      return last;
    }
    await test({ tag, sm, metrics, session, prompt, secret, redacted });
    const branch = sm.getBranch();
    if (!flag) {
      const snapshots = branch.filter(
        (e) => e.type === "custom_message" && e.customType === "pi-carry:meter:v1",
      );
      assert(snapshots.length > 0 && snapshots.every((e) => !e.display), "missing hidden usage snapshots");
      metrics.snapshots = snapshots.length;
    }
    const reopenStart = performance.now();
    const reopened = SessionManager.open(sm.getSessionFile(), dir);
    assert.equal(reopened.getLeafId(), sm.getLeafId());
    assert.deepEqual(
      reopened.buildSessionContext().messages,
      JSON.parse(JSON.stringify(sm.buildSessionContext().messages)),
    );
    for (const e of branch)
      if (e.type === "message" && e.message.toolName === "get_report") {
        const i = Number(e.message.toolCallId.split("-")[1]);
        assert(body(reopened.getEntry(e.id).message) === evidence(tag, i), "raw evidence changed on disk");
      }
    if (metadata) metrics.reopenAndVerifyMs = Math.round(performance.now() - reopenStart);
    metrics.branchEntries = branch.length;
    metrics.edits = branch.filter((e) => e.type === "context_edit" && e.targetId !== redacted).length;
    metrics.compactions = branch.filter((e) => e.type === "compaction").length;
    return metrics;
  } finally {
    if (session) {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    }
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  }
}

function result(messages, id, failed = false) {
  const m = messages.find((m) => m.role === "toolResult" && m.toolCallId === id);
  assert(m, `missing ${id}`);
  assert.equal(m.isError, failed, `${id}: ${body(m).slice(0, 160)}`);
  return body(m);
}
const refOf = (sm, id) => sm.getBranch().find((e) => e.type === "message" && e.message.toolCallId === id).id;

// Two reports per turn: the last report alone fits the protected tail, but both must survive.
async function workload(t, batches, pressure) {
  const { sm, metrics, tag, prompt } = t;
  let n = 0,
    priorEdits = 0,
    projected = 0;
  for (let b = 0; b < batches; b++) {
    const turns = Array.from({ length: 4 }, () => [report(n++), report(n++)]);
    let step = 0;
    await prompt(`Process ${tag} batch ${b}`, turns, (messages, input, edits) => {
      if (step) {
        for (const c of turns[step - 1])
          assert(result(messages, c.id) === evidence(tag, c.arguments.i), "fresh result changed");
        if (edits !== priorEdits) {
          assert(projected > metrics.threshold, "early archival");
          assert(input <= metrics.threshold, "archive failed to relieve pressure");
          metrics.peakBeforeCut = Math.max(metrics.peakBeforeCut, projected);
        } else assert(projected <= metrics.threshold, "pressure missed");
      }
      if (step < turns.length)
        projected =
          input +
          estimateTokens({ role: "assistant", content: turns[step] }) +
          turns[step].reduce(
            (sum, c) =>
              sum + estimateTokens({ role: "toolResult", content: text(evidence(tag, c.arguments.i)) }),
            0,
          );
      priorEdits = edits;
      step++;
    });
  }
  metrics.reports = n;
  assert.equal(metrics.summaryRequests, 0);
  assert(!sm.getBranch().some((e) => e.type === "compaction"));
  if (!pressure) {
    assert.equal(priorEdits, 0);
    assert(metrics.peakInput > 400_000 && metrics.peakInput < metrics.threshold);
    return;
  }
  assert(metrics.editBatches >= 2);
  const targets = sm
    .getBranch()
    .filter((e) => e.type === "context_edit" && e.targetId !== t.redacted)
    .map((e) => e.targetId);
  assert.equal(new Set(targets).size, targets.length);
  // Deep branches may rank by savings rather than age. Recover a result actually archived.
  const ref = targets[0];
  const index = Number(sm.getEntry(ref).message.toolCallId.split("-")[1]);
  const original = evidence(tag, index);
  const projection = sm.buildSessionContext().messages;
  for (const id of targets) {
    const raw = sm.getEntry(id).message;
    assert.equal(raw.toolName, "get_report");
    const marker = result(projection, raw.toolCallId);
    assert(marker.includes(id) && marker.includes("carry_recall") && !marker.includes("evidence:"));
  }
  await t.session.reload();
  let offset = 0,
    recovered = "",
    page = 0;
  do {
    const id = `page-${page++}`;
    const messages = await prompt(`Recover ${page}`, [[recall(id, { ref, offset })]]);
    const part = JSON.parse(result(messages, id));
    assert.equal(part.offset, offset);
    assert.equal(part.length, original.length);
    recovered += part.text;
    offset = part.next;
    if (offset != null) assert(offset === recovered.length && offset < original.length && part.text.length > 0);
  } while (offset != null);
  assert(recovered === original, "paged recovery differed");
  metrics.recoveredChars = recovered.length;
  const found = await prompt("Search", [
    [
      recall("search", { query: `evidence:${index} seam`, role: "toolResult" }),
      recall("private", { ref: t.secret }),
      recall("omitted", { ref: t.redacted }),
      recall("private-search", { query: "SECRET_" }),
    ],
  ]);
  result(found, "omitted", true);
  assert.deepEqual(JSON.parse(result(found, "private-search")).results, []);
  result(found, "private", true);
  assert(JSON.parse(result(found, "search")).results.some((r) => r.ref === ref));
  if (!flag) {
    const refs = targets.slice(0, 5);
    const combined = await prompt("Read archived together", [
      [
        recall("many", { refs: [...refs, t.secret, t.redacted], query: "seam", length: 64 }),
        recall("snapshots", { role: "custom" }),
      ],
    ]);
    assert.deepEqual(JSON.parse(result(combined, "snapshots")).results, [], "usage snapshots pollute recall");
    const rows = JSON.parse(result(combined, "many"));
    assert.deepEqual(rows.missing.sort(), [t.secret, t.redacted].sort());
    assert.deepEqual(rows.results.map((r) => r.ref).sort(), refs.sort());
    for (const r of rows.results) {
      const source = body(sm.getEntry(r.ref).message);
      assert.equal(r.offset, source.indexOf("seam"));
      assert.equal(r.text, source.slice(r.offset, r.offset + 64));
    }
  }
  assert.equal(metrics.summaryRequests, 0);
}

async function fallback({ prompt, sm, metrics, redacted }) {
  // No large old tool output: 24 user documents (480k estimated tokens) plus one new report.
  for (let i = 0; i < 24; i++) await prompt(`Document ${i}\n${"context ".repeat(10_000)}`, []);
  assert.equal(metrics.summaryRequests, 0);
  const next = await prompt("Keep the last response intact.", [[report(0)]]);
  assert(result(next, "report-0") === evidence(metrics.tag, 0));
  assert(metrics.summaryRequests > 0);
  assert(next.some((m) => body(m).includes("Native summary fixture")));
  const branch = sm.getBranch();
  assert(!branch.some((e) => e.type === "context_edit" && e.targetId !== redacted));
  assert(branch.some((e) => e.type === "compaction" && !e.fromHook && e.tokensBefore > metrics.threshold));
}

async function branchTest(t) {
  const { prompt, sm, session, tag } = t;
  await workload(t, 3, false);
  const originalLeaf = sm.getLeafId(),
    ref = refOf(sm, "report-0");
  const note = "BRANCH_A_NOTE";
  if (!flag) {
    const list = await prompt("Inspect", [[call("list", "working_context", {})]]);
    const view = JSON.parse(result(list, "list"));
    assert(view.tokens > 400_000 && view.capacity === t.metrics.threshold && view.automatic);
    const edits = [0, 1, 2, 3].map((i) => {
      const entry = view.entries.find((r) => r.ref === refOf(sm, `report-${i}`));
      assert(entry?.editable && entry.tool === "get_report");
      return { ref: entry.ref, text: i === 3 ? "" : `${note}-${i}` };
    });
    const changed = await prompt("Distill", [[call("distill", "working_context", { edits }), report(30)]]);
    result(changed, "distill");
    for (const [i, edit] of edits.entries()) {
      const marker = result(changed, `report-${i}`);
      assert(
        marker.includes(edit.ref) && marker.includes(edit.text || "omitted") && !marker.includes("evidence:"),
      );
    }
    assert(result(changed, "report-30") === evidence(tag, 30));
    const read = await prompt("Recover edited", [
      [recall("recover", { ref }), recall("omission", { ref: edits[3].ref })],
    ]);
    assert(result(read, "omission").includes("evidence:3 begin"));
    assert(result(read, "recover").includes("evidence:0 begin"));
  }
  const checkpoint = flag
    ? call("note", "carry_checkpoint", { note })
    : call("note", "working_context", { working: note });
  const cut = await prompt("Checkpoint", [[checkpoint, report(31)]], undefined, false);
  result(cut, "note");
  assert(result(cut, "report-31") === evidence(tag, 31));
  assert(sm.getBranch().some((e) => e.type === "compaction" && e.summary.includes(note)));
  const cutLeaf = sm.getLeafId(),
    sibling = refOf(sm, "report-31");
  assert(!(await session.navigateTree(originalLeaf)).cancelled);
  const other = await prompt("Branch B", [[recall("sibling", { ref: sibling })]], (messages) => {
    assert(!messages.some((m) => body(m).includes(note) || body(m).includes("evidence:31 begin")));
    assert(result(messages, "report-0") === evidence(tag, 0));
  });
  result(other, "sibling", true);
  assert(!(await session.navigateTree(cutLeaf)).cancelled);
  const back = await prompt("Resume A", [[recall("again", { ref })]]);
  assert(!back.some((m) => body(m).includes("Branch B")));
  assert(result(back, "again").includes("evidence:0 begin"));
  assert(back.some((m) => body(m).includes(note)));
}

async function isolated(t) {
  const { tag, prompt } = t;
  await workload(t, 5, true);
  const reports = await prompt("Search old records", [
    [recall("old", { query: "evidence:0 begin", role: "toolResult" })],
  ]);
  const hits = JSON.parse(result(reports, "old")).results;
  assert(hits.length && hits.every((m) => m.text.includes(`[${tag}]`)));
}

async function measure(name, job) {
  const start = performance.now(),
    cpu = process.cpuUsage();
  let previous = start,
    gap = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    gap = Math.max(gap, now - previous);
    previous = now;
  }, 2);
  try {
    const results = await job();
    await tick();
    const usage = process.cpuUsage(cpu);
    console.log(
      JSON.stringify({
        name,
        results,
        ms: Math.round(performance.now() - start),
        cpuMs: Math.round((usage.user + usage.system) / 1000),
        maxTimerGapMs: Math.round(Math.max(gap, performance.now() - previous)),
        processHighWaterMiB: Math.ceil(process.resourceUsage().maxRSS / 1024),
      }),
    );
  } finally {
    clearInterval(timer);
  }
}

await measure("no-pressure", () => run("long", 500_000, (t) => workload(t, 3, false)));
await measure("pressure", () => run("standard", 500_000, (t) => workload(t, 8, true)));
await measure("double-window", () => run("double", 1_000_000, (t) => workload(t, 14, true)));
await measure("deep-history", () => run("deep", 500_000, (t) => workload(t, 5, true)));
await measure("native-fallback", () => run("native", 500_000, fallback));
await measure("branch", () => run("branch", 500_000, branchTest));
await measure("concurrent", () =>
  Promise.all(Array.from({ length: 4 }, (_, i) => run(`peer-${i}`, 500_000, isolated))),
);
