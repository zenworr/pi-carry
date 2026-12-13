import { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const model = { ...getBuiltinModel("openai", "gpt-4o"), contextWindow: 14000 };
const text = (value: string) => [{ type: "text" as const, text: value }];
const call = (id: string, name: string, args = {}) => ({
  type: "toolCall" as const,
  id,
  name,
  arguments: args,
});
function assistant(content: AssistantMessage["content"], input = 200): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason: content.some((c) => c.type === "toolCall") ? "toolUse" : "stop",
    usage: {
      input,
      output: 10,
      totalTokens: input + 10,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
    },
  };
}
const old = "EVIDENCE 02198 " + "x".repeat(21600);
const fresh = "NEW_RESULT " + "x".repeat(3600);
const fixture: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "fetch_report",
    label: "Report",
    description: "Load the fixture",
    parameters: Type.Object({}),
    async execute() {
      return { content: text(fresh), details: {} };
    },
  });
};

// Real Pi dispatch, built-in summarizer and provider payloads. Only the transport is scripted.
async function setup(
  t: TestContext,
  replies: AssistantMessage[],
  options: {
    virtual?: number;
    budget?: { window: number; reserve: number; keep: number };
    blockImages?: boolean;
    file?: boolean;
    extensions?: ExtensionFactory[];
    enabled?: boolean;
    recall?: boolean;
    noReport?: boolean;
    carryLast?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "carry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sm = options.file ? SessionManager.create(dir, dir) : SessionManager.inMemory(dir);
  sm.appendMessage({ role: "user", timestamp: Date.now(), content: "Keep the build private." });
  sm.appendMessage(assistant([call("archive", "fetch_report")]));
  const ref = sm.appendMessage({
    role: "toolResult",
    timestamp: Date.now(),
    toolName: "fetch_report",
    toolCallId: "archive",
    content: text(old),
    isError: false,
  });
  sm.appendMessage(assistant(text("Noted.")));
  const settingsManager = SettingsManager.inMemory({
    compaction: {
      enabled: options.enabled ?? true,
      reserveTokens: 500,
      keepRecentTokens: 8000,
      modelOverrides: {
        [`${model.provider}/${model.id}`]: {
          reserveTokens: options.budget?.reserve ?? 2000,
          keepRecentTokens: options.budget?.keep ?? 300,
        },
        "fixture/route": { reserveTokens: 500, keepRecentTokens: 300 },
      },
    },
    images: { blockImages: options.blockImages ?? false },
    retry: { enabled: false },
    cacheWarming: "off",
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    noContextFiles: true,
    systemPromptOverride: () => "Test only.",
    extensionsOverride: options.carryLast
      ? (base) => ({ ...base, extensions: base.extensions.toReversed() })
      : undefined,
    additionalExtensionPaths: [process.env.CARRY_PACKAGE ?? resolve(import.meta.dirname, "../src/index.ts")],
    extensionFactories: [...(options.noReport ? [] : [fixture]), ...(options.extensions ?? [])],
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
  let selected: NonNullable<ReturnType<ModelRuntime["getModel"]>> = options.budget
    ? { ...model, contextWindow: options.budget.window }
    : model;
  if (options.virtual !== undefined) {
    const physical = { ...model, contextWindow: 8192 };
    const lookup = runtime.getPhysicalModel.bind(runtime);
    runtime.getPhysicalModel = (p, id) => (p === model.provider && id === model.id ? physical : lookup(p, id));
    runtime.registerVirtualModel({
      provider: "fixture",
      id: "route",
      name: "Route",
      contextWindow: options.virtual,
      route: () => ({ model: physical, thinkingLevel: "off" }),
    });
    selected = runtime.getModel("fixture", "route")!;
  }
  const sent: Message[][] = [];
  runtime.hasConfiguredAuth = () => true;
  runtime.checkAuth = async () => ({ type: "api_key" });
  runtime.getAuth = async () => ({ auth: { apiKey: "fixture" } });
  runtime.streamSimple = (_model, ctx) => {
    const stream = createAssistantMessageEventStream();
    sent.push(ctx.messages);
    const reply = replies.shift() ?? assistant(text("UNEXPECTED CALL"));
    stream.push({ type: "start", partial: reply });
    stream.push({ type: "done", reason: reply.stopReason as "stop" | "toolUse" | "length", message: reply });
    stream.end();
    return stream;
  };
  const { session } = await createAgentSession({
    model: selected,
    cwd: dir,
    agentDir: dir,
    modelRuntime: runtime,
    resourceLoader,
    sessionManager: sm,
    settingsManager,
    noTools: "builtin",
    excludeTools: options.recall === false ? ["carry_recall"] : undefined,
  });
  const errors: string[] = [];
  await session.bindExtensions({ mode: "rpc", onError: (e) => errors.push(e.error) });
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    assert.deepEqual(errors, []);
  });
  return { session, sm, sent, dir, ref };
}

const high = () => assistant([call("fresh", "fetch_report")], 11600);
const done = () => assistant(text("Done"));

export { setup, assistant, call, text, high, done, old };
