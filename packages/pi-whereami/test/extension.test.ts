import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { CHECK_TYPE, PROMPT_TYPE, PROMPT_CANCELLED_TYPE, REQUEST_TYPE, restoreState, restoreHudProgress, CHECKPOINT_TYPE, TOOL_NAME } from "../state.ts";

// The monorepo has an older local PI installation. Resolve pi-ai from the
// host PI dependency tree for this test; extension imports remain normal.
let piAi: string;
try {
  piAi = import.meta.resolve("@earendil-works/pi-ai");
} catch {
  piAi = new URL("../node_modules/@earendil-works/pi-ai/dist/index.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href;
}
const hostPiRoot = join(dirname(dirname(process.execPath)), "lib/node_modules/@earendil-works/pi-coding-agent");
const hostPiAi = pathToFileURL(join(hostPiRoot, "node_modules/@earendil-works/pi-ai/dist/index.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-ai") {
      return nextResolve(context.parentURL?.startsWith(pathToFileURL(hostPiRoot).href) ? hostPiAi : piAi, context);
    }
    return nextResolve(specifier, context);
  },
});
const { default: whereami } = await import("../index.ts");
// The workspace lockfile predates context edits. Exercise the SDK targeted by
// this extension, falling back to the installed host Pi for this offline test.
const localPi = import.meta.resolve("@earendil-works/pi-coding-agent");
const [major, minor] = JSON.parse(readFileSync(new URL("../package.json", localPi), "utf8")).version.split(".").map(Number);
const modernPi = major > 0 || minor >= 87 ? localPi :
  pathToFileURL(join(hostPiRoot, "dist/index.js")).href;
const { SessionManager } = await import(modernPi);
const defaultAgentDir = mkdtempSync(join(tmpdir(), "pi-whereami-config-"));
// Keep most behavioral tests on the old cadence; dedicated config tests below
// verify the new defaults and configurable schedule independently.
mkdirSync(join(defaultAgentDir, "whereami"), { recursive: true });
writeFileSync(join(defaultAgentDir, "whereami", "config.json"), JSON.stringify({ intervals: [12, 8, 6, 4] }));
after(() => rmSync(defaultAgentDir, { recursive: true, force: true }));

function harness(sessionManager = SessionManager.inMemory("/tmp"), agentDir = defaultAgentDir, hasUI = true) {
  const handlers = new Map<string, Function[]>();
  let tool: any;
  let toolAvailable = true;
  let pendingMessages = false;
  let widgetError = false;
  let running = false;
  const widgets = new Map<string, { content: string[]; placement: string }>();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    whereami({
      on(name: string, handler: Function) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
      registerTool(definition: unknown) { tool = definition; },
      getActiveTools() { return toolAvailable ? [TOOL_NAME] : []; },
      setActiveTools(names: string[]) { toolAvailable = names.includes(TOOL_NAME); },
    } as any);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
  const ctx = {
    sessionManager, model: { id: "test-model" }, hasPendingMessages: () => pendingMessages, hasUI, isIdle: () => !running,
    ui: {
      theme: { fg: (_color: string, text: string) => text },
      setWidget(key: string, content: string[] | undefined, options: { placement: string }) {
        if (widgetError) throw new Error("widget unavailable");
        if (content) widgets.set(key, { content, placement: options.placement });
        else widgets.delete(key);
      },
    },
  };
  const emit = async (name: string, event: any = {}) => {
    if (name === "agent_start") running = true;
    if (name === "agent_end") running = false;
    let result;
    for (const handler of handlers.get(name) ?? []) result = await handler(event, ctx);
    if (name === "agent_before_settle") {
      for (const entry of result?.entries ?? []) {
        if (entry.type === "custom") sessionManager.appendCustomEntry(entry.customType, entry.data);
        if (entry.type === "custom_message") sessionManager.appendCustomMessageEntry(entry.customType, entry.content, entry.display);
      }
    }
    return result;
  };
  const boundary = async (toolResults: any[], outcome = "completed", blocks?: any[]) => {
    const results = toolResults.map((result, i) => ({
      ...result, role: "toolResult", toolCallId: result.toolCallId ?? `call-${i}`,
      content: result.content ?? [{ type: "text", text: "done" }], timestamp: Date.now(),
    }));
    const message = {
      role: "assistant", content: blocks ?? results.map((result) => ({
        type: "toolCall", id: result.toolCallId, name: result.toolName, arguments: {},
      })), timestamp: Date.now(), stopReason: outcome === "completed" ? (results.length ? "toolUse" : "stop") : outcome,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    };
    const messageEntryId = sessionManager.appendMessage(message);
    const toolResultEntryIds = results.map((result) => sessionManager.appendMessage(result));
    const result = await emit("turn_end", { entries: [], message, toolResults: results, toolResultEntryIds, messageEntryId, outcome });
    for (const entry of result?.entries ?? []) {
      if (entry.type === "custom_message") sessionManager.appendCustomMessageEntry(entry.customType, entry.content, entry.display);
      if (entry.type === "custom") sessionManager.appendCustomEntry(entry.customType, entry.data);
      if (entry.type === "context_edit") sessionManager.appendContextEdit(entry.targetId, entry.replacement);
    }
    return result;
  };
  // Match the host's conversion of thrown execution errors into failed results.
  const execute = async (id: string, params: any) => {
    try {
      return await tool.execute(id, params);
    } catch (error) {
      return { content: [{ type: "text", text: (error as Error).message }], details: {}, isError: true };
    }
  };
  const actions = (n: number) => Array.from({ length: n }, (_, i) => ({ role: "toolResult", toolName: "read", toolCallId: `id-${i}`, isError: false }));
  const decisions = async (n: number, outcome = "completed") => {
    let result;
    for (let i = 0; i < n; i++) {
      result = await boundary(actions(1), outcome);
      if (i < n - 1) assert.notEqual(result?.continue, true, "check triggered before the expected decision");
    }
    return result;
  };
  return { ctx, emit, boundary, execute, actions, decisions, widgets, eventNames: () => [...handlers.keys()], setWidgetError(error: boolean) { widgetError = error; }, setToolAvailable(available: boolean) { toolAvailable = available; }, setPendingMessages(pending: boolean) { pendingMessages = pending; }, get tool() { return tool; } };
}

async function collectCheckpoint(h: ReturnType<typeof harness>, scope = "renderer") {
  const recorded = await h.tool.execute("hud-sample", { level: "module", scope, state: "dirty propagation is likely", next: "inspect invalidation" });
  assert.deepEqual(Object.keys(recorded.details), ["checkpoint"]);
  assert.match(recorded.details.checkpoint, /^\[whereami checkpoint\]/);
  assert.equal(recorded.content[0].text, "Checkpoint recorded; continue the task.");
  return h.boundary([{ toolName: TOOL_NAME, toolCallId: "hud-sample", isError: false, details: recorded.details }]);
}

// Original arguments from the checkpoint rejected on 2026-09-30 (state: 179 characters).
const longCheckpoint = {
  level: "repo/双包架构（sdk + app）",
  scope: "将 sdk/src/paper.wgsl 移入 app，SDK 仅保留唯一默认 stroke shader",
  state: "已定位全部引用链：SDK 内 layer._installBuiltinPaper、renderer.paperPipeline、render-pipeline/webgpu-renderer/n1paper 三处测试；app 侧 newPaper 后 layer0 shader 由文件持久化回填，仅新建 Paper 路径需 app 注入网格 shader",
  next: "确定 app→layer0 的 shader 注入机制（app 侧 newPaper 后 setShaderSource vs SDK 注入选项），再实施迁移",
};

test("the original 179-character checkpoint updates the HUD and survives session-file resume", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-whereami-long-"));
  try {
    const h = harness(SessionManager.create(dir, dir));
    await h.emit("session_start");
    await h.emit("agent_start");
    assert.equal((await h.decisions(12))?.continue, true);
    assert.equal(longCheckpoint.state.length, 179);
    const recorded = await h.tool.execute("long", longCheckpoint);
    assert.equal(recorded.content[0].text, "Checkpoint recorded; continue the task.");
    const after = await h.boundary([{ toolName: TOOL_NAME, toolCallId: "long", isError: false, ...recorded }], "completed", [
      { type: "thinking", thinking: "Re-orienting." },
      { type: "toolCall", name: TOOL_NAME, id: "long", arguments: longCheckpoint },
    ]);
    assert.equal(after.continue, undefined);
    const checkpoint = h.ctx.sessionManager.getBranch().find((entry: any) => entry.customType === CHECKPOINT_TYPE);
    assert.equal(checkpoint.content, recorded.details.checkpoint);
    assert.ok(checkpoint.content.includes(`State: ${longCheckpoint.state}`));
    assert.deepEqual(restoreHudProgress(h.ctx.sessionManager.getBranch()), { decisions: 12, checkpoints: 1 });
    const hud = h.widgets.get("pi-whereami")!.content;
    assert.match(hud[0], /Checkpoint at decision 12/);
    assert.equal(hud[1], `Level: ${longCheckpoint.level} · Scope: ${longCheckpoint.scope}`);
    assert.equal(hud[2], `State: ${longCheckpoint.state.slice(0, 159)}…`);
    assert.equal(hud[3], `Next: ${longCheckpoint.next}`);

    const resumedManager = SessionManager.open(h.ctx.sessionManager.getSessionFile()!);
    const resumedCheckpoint = resumedManager.getBranch().find((entry: any) => entry.customType === CHECKPOINT_TYPE);
    assert.equal(resumedCheckpoint.content, recorded.details.checkpoint);
    const resumed = harness(resumedManager);
    await resumed.emit("session_start");
    await resumed.emit("agent_start");
    assert.deepEqual(resumed.widgets.get("pi-whereami")!.content, hud);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid checkpoint execution names the field and reason as a tool error", async () => {
  const h = harness();
  for (const [params, reason] of [
    [{ level: "module", scope: "renderer", next: "inspect" }, 'missing field "state"'],
    [{ ...longCheckpoint, state: " \t " }, 'field "state" must not be empty'],
    [{ ...longCheckpoint, next: "read\nthen edit" }, 'field "next" must be a single line'],
  ] as const) {
    await assert.rejects(h.tool.execute("bad", params), { message: `Invalid checkpoint: ${reason}. Continue the task.` });
    const result = await h.execute("bad", params);
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, `Invalid checkpoint: ${reason}. Continue the task.`);
  }
});

test("checkpoint records outside a re-orientation window without advancing decision progress", async () => {
  const h = harness();
  await h.emit("session_start");
  await h.emit("agent_start");
  await h.emit("message_start", { message: { role: "user" } });
  await h.decisions(5);
  const recorded = await h.tool.execute("spontaneous", {
    level: "module", scope: "renderer", state: "checking current position", next: "continue analysis",
  });
  assert.equal(recorded.content[0].text, "Checkpoint recorded; continue the task.");
  const after = await h.boundary([{ toolName: TOOL_NAME, toolCallId: "spontaneous", isError: false, details: recorded.details }]);
  assert.deepEqual(after.entries.map((entry: any) => entry.type), ["custom_message"]);
  assert.equal(h.ctx.sessionManager.getBranch().some((entry: any) => entry.type === "context_edit"), false);
  assert.deepEqual(restoreState(h.ctx.sessionManager.getBranch()), { stage: 0, decisionsSinceCheck: 5 });
  assert.deepEqual(restoreHudProgress(h.ctx.sessionManager.getBranch()), { decisions: 5, checkpoints: 1 });
  assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 5\/12 · Checkpoint at decision 5/);
  assert.equal(await h.decisions(6), undefined);
  assert.equal((await h.decisions(1))?.continue, true);
});

test("a checkpoint remains valid after the requested collection turn was missed", async () => {
  const h = harness();
  await h.emit("session_start");
  await h.emit("agent_start");
  await h.decisions(12);
  const missed = await h.boundary(h.actions(1));
  assert.equal(missed?.continue, undefined);
  assert.deepEqual(restoreState(h.ctx.sessionManager.getBranch()), { stage: 1, decisionsSinceCheck: 1 });

  const recorded = await h.tool.execute("late", {
    level: "module", scope: "renderer", state: "late checkpoint is still valid", next: "continue task",
  });
  assert.equal(recorded.content[0].text, "Checkpoint recorded; continue the task.");
  await h.boundary([{ toolName: TOOL_NAME, toolCallId: "late", isError: false, details: recorded.details }]);
  assert.deepEqual(restoreState(h.ctx.sessionManager.getBranch()), { stage: 1, decisionsSinceCheck: 1 });
  assert.deepEqual(restoreHudProgress(h.ctx.sessionManager.getBranch()), { decisions: 13, checkpoints: 1 });
  assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 13\/20 · Checkpoint at decision 13/);
});

test("HUD stays visible between runs and keeps cumulative progress through successful checkpoints", async () => {
  const h = harness();
  assert.equal(CHECKPOINT_TYPE, "pi-whereami-checkpoint");
  assert.equal(h.tool.name, "whereami_checkpoint");
  assert.equal(h.tool.label, "Checkpoint");
  assert.match(h.tool.description, /checkpoint/i);
  await h.emit("session_start");
  assert.equal(h.widgets.size, 0);
  assert.equal(h.ctx.sessionManager.getBranch().length, 0);
  await h.emit("agent_start");
  await h.emit("message_start", { message: { role: "user" } });
  assert.deepEqual(h.widgets.get("pi-whereami"), {
    content: ["WhereAmI · Decisions: 0/12 · No checkpoint yet"], placement: "aboveEditor",
  });
  await h.decisions(3);
  assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 3\/12/);
  await h.decisions(9);
  assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 12\/20 · No checkpoint yet/);
  await collectCheckpoint(h);
  assert.deepEqual(h.widgets.get("pi-whereami")?.content, [
    "WhereAmI · Decisions: 12/20 · Checkpoint at decision 12", "Level: module · Scope: renderer",
    "State: dirty propagation is likely", "Next: inspect invalidation",
  ]);
  assert.deepEqual(restoreHudProgress(h.ctx.sessionManager.getBranch()), { decisions: 12, checkpoints: 1 });
  const checkpoints = () => h.ctx.sessionManager.getBranch().filter((entry: any) => entry.customType === CHECKPOINT_TYPE);
  assert.equal(checkpoints()[0].content, "[whereami checkpoint]\n\nLevel: module\nScope: renderer\nState: dirty propagation is likely\nNext: inspect invalidation");
  assert.equal(JSON.stringify(h.ctx.sessionManager.buildSessionContext().messages).includes("Decisions:"), false);
  await h.decisions(1);
  assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 13\/20/);
  await h.decisions(7);
  assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 20\/26 · Checkpoint at decision 12/);
  await collectCheckpoint(h, "pipeline");
  assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 20\/26/);
  assert.match(h.widgets.get("pi-whereami")!.content[1], /Scope: pipeline/);
  assert.equal(checkpoints().length, 2);
  await h.boundary([], "completed", [{ type: "text", text: "Finished." }]);
  const lastWidget = h.widgets.get("pi-whereami");
  await h.emit("agent_end");
  assert.deepEqual(h.widgets.get("pi-whereami"), lastWidget);
  await h.emit("agent_before_settle");
  assert.deepEqual(h.widgets.get("pi-whereami"), lastWidget);
  await h.emit("agent_start");
  assert.deepEqual(h.widgets.get("pi-whereami"), lastWidget);
  await h.emit("session_shutdown");
  assert.equal(h.widgets.size, 0);
});

test("new user input resets HUD counts and fields; failed collection leaves fields empty", async () => {
  const h = harness();
  await h.emit("session_start");
  await h.emit("agent_start");
  await h.decisions(12);
  await collectCheckpoint(h);
  await h.emit("message_start", { message: { role: "custom" } });
  assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 12\/20/);
  await h.emit("agent_end");
  const user = { role: "user", content: [{ type: "text", text: "new task" }], timestamp: Date.now() };
  h.ctx.sessionManager.appendMessage(user);
  await h.emit("message_start", { message: user });
  const emptyContent = ["WhereAmI · Decisions: 0/12 · No checkpoint yet"];
  assert.deepEqual(h.widgets.get("pi-whereami")?.content, emptyContent);
  await h.emit("agent_start");
  assert.deepEqual(h.widgets.get("pi-whereami")?.content, emptyContent);
  await h.decisions(12);
  const malformed = await h.execute("bad-hud", { level: "module" });
  await h.boundary([{ toolName: TOOL_NAME, ...malformed }]);
  assert.deepEqual(h.widgets.get("pi-whereami")?.content, [
    "WhereAmI · Decisions: 12/20 · No checkpoint yet",
  ]);
  await h.decisions(8);
  await collectCheckpoint(h, "new task");
  assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 20\/26 · Checkpoint at decision 20/);
  assert.match(h.widgets.get("pi-whereami")!.content[1], /^Level:.*Scope: new task/);
  const lastWidget = h.widgets.get("pi-whereami");
  await h.emit("agent_end");
  assert.deepEqual(h.widgets.get("pi-whereami"), lastWidget);
});

test("HUD restores active-branch counts while staying hidden until execution resumes", async () => {
  const h = harness();
  await h.emit("session_start");
  await h.emit("agent_start");
  await h.decisions(12);
  const beforeCheckpoint = h.ctx.sessionManager.getLeafId();
  await collectCheckpoint(h);
  await h.decisions(1);
  const resumed = harness(h.ctx.sessionManager);
  await resumed.emit("session_start");
  assert.equal(resumed.widgets.size, 0);
  await resumed.emit("agent_start");
  assert.match(resumed.widgets.get("pi-whereami")!.content[0], /Decisions: 13\/20/);
  assert.match(resumed.widgets.get("pi-whereami")!.content[1], /Scope: renderer/);
  h.ctx.sessionManager.branch(beforeCheckpoint);
  await resumed.emit("session_tree");
  assert.deepEqual(resumed.widgets.get("pi-whereami")?.content, ["WhereAmI · Decisions: 12/20 · No checkpoint yet"]);
  await resumed.emit("agent_end");
  await resumed.emit("session_tree");
  assert.equal(resumed.widgets.size, 0);
  const user = { role: "user", content: [{ type: "text", text: "next task" }], timestamp: Date.now() };
  h.ctx.sessionManager.appendMessage(user);
  await resumed.emit("session_start");
  await resumed.emit("agent_start");
  assert.match(resumed.widgets.get("pi-whereami")!.content[0], /Decisions: 0\/12/);
  await resumed.emit("session_shutdown");
  assert.equal(resumed.widgets.size, 0);
});

test("resume and tree navigation keep fields aligned with checkpoints since the latest user input", async () => {
  const h = harness();
  await h.emit("session_start");
  await h.emit("agent_start");
  await h.decisions(12);
  await collectCheckpoint(h, "old task");
  const oldTask = h.ctx.sessionManager.getLeafId();
  const user = { role: "user", content: [{ type: "text", text: "new task" }], timestamp: Date.now() };
  h.ctx.sessionManager.appendMessage(user);
  await h.emit("message_start", { message: user });
  await h.decisions(12);
  const malformed = await h.execute("bad-hud", { level: "module" });
  await h.boundary([{ toolName: TOOL_NAME, ...malformed }]);
  const withoutCheckpoint = h.ctx.sessionManager.getLeafId();
  const emptyContent = ["WhereAmI · Decisions: 12/20 · No checkpoint yet"];
  const resumed = harness(h.ctx.sessionManager);
  await resumed.emit("session_start");
  await resumed.emit("agent_start");
  assert.deepEqual(resumed.widgets.get("pi-whereami")?.content, emptyContent);
  assert.equal(h.ctx.sessionManager.getBranch().filter((entry: any) => entry.customType === CHECKPOINT_TYPE).length, 1);

  h.ctx.sessionManager.branch(oldTask);
  await resumed.emit("session_tree");
  assert.match(resumed.widgets.get("pi-whereami")!.content[0], /Checkpoint at decision 12/);
  assert.match(resumed.widgets.get("pi-whereami")!.content[1], /Scope: old task/);
  h.ctx.sessionManager.branch(withoutCheckpoint);
  await resumed.emit("session_tree");
  assert.deepEqual(resumed.widgets.get("pi-whereami")?.content, emptyContent);
  await resumed.decisions(8);
  await collectCheckpoint(resumed, "new task");
  assert.match(resumed.widgets.get("pi-whereami")!.content[0], /Checkpoint at decision 20/);
  assert.match(resumed.widgets.get("pi-whereami")!.content[1], /Scope: new task/);
  const latestWidget = resumed.widgets.get("pi-whereami");
  await resumed.decisions(6);
  const invalid = await resumed.execute("bad-hud", { level: "module" });
  await resumed.boundary([{ toolName: TOOL_NAME, ...invalid }]);
  assert.match(resumed.widgets.get("pi-whereami")!.content[0], /Checkpoint at decision 20/);
  assert.deepEqual(resumed.widgets.get("pi-whereami")!.content.slice(1), latestWidget!.content.slice(1));
});

test("errors, aborts, and collection cancellation retain the HUD without a pending update", async () => {
  for (const outcome of ["error", "aborted"]) {
    const h = harness();
    await h.emit("session_start");
    await h.emit("agent_start");
    await h.decisions(11);
    await h.decisions(1, outcome);
    assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 11\/12/);
    await h.emit("agent_end");
    await h.emit("agent_before_settle");
    assert.deepEqual(h.widgets.get("pi-whereami")?.content, [
      "WhereAmI · Decisions: 11/12 · No checkpoint yet",
    ]);
    await h.emit("agent_start");
    await h.decisions(1);
    assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 12\/20 · No checkpoint yet/);
    await h.emit("agent_end");
    await h.emit("agent_before_settle");
    assert.deepEqual(h.widgets.get("pi-whereami")?.content, [
      "WhereAmI · Decisions: 12/20 · No checkpoint yet",
    ]);
  }
});

test("deferred checks shift the next target without a transient checkpoint status", async () => {
  const h = harness();
  await h.emit("session_start");
  await h.emit("agent_start");
  h.setToolAvailable(false);
  await h.decisions(12);
  assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 12\/12 · No checkpoint yet/);
  h.setToolAvailable(true);
  await h.decisions(1);
  assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 13\/21 · No checkpoint yet/);
  await collectCheckpoint(h);
  assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 13\/21/);
  const resumed = harness(h.ctx.sessionManager);
  await resumed.emit("session_start");
  await resumed.emit("agent_start");
  assert.deepEqual(resumed.widgets.get("pi-whereami"), h.widgets.get("pi-whereami"));
});

test("headless mode and widget failures preserve trigger checks and checkpoint behavior", async () => {
  for (const hasUI of [false, true]) {
    const h = harness(undefined, undefined, hasUI);
    h.setWidgetError(true);
    await h.emit("session_start");
    await h.emit("agent_start");
    assert.equal((await h.decisions(12))?.continue, true);
    const result = await collectCheckpoint(h);
    assert.equal(result.entries.at(-1).customType, CHECKPOINT_TYPE);
    assert.equal(h.ctx.sessionManager.getBranch().filter((entry: any) => entry.customType === CHECKPOINT_TYPE).length, 1);
    assert.equal(h.widgets.size, 0);
    await h.emit("agent_end");
    await h.emit("session_shutdown");
  }
});

async function triggerNextCheck(h: ReturnType<typeof harness>) {
  for (let i = 0; i < 100; i++) {
    const result = await h.decisions(1);
    if (result?.continue === true) return result;
  }
  assert.fail("check did not trigger");
}

async function injectedPrompt(h: ReturnType<typeof harness>): Promise<string> {
  await h.emit("session_start");
  await triggerNextCheck(h);
  const prompt = h.ctx.sessionManager.getBranch().findLast((entry: any) =>
    entry.type === "custom_message" && entry.customType === PROMPT_TYPE);
  assert.ok(prompt, "the request prompt must be persisted at the tail");
  assert.equal(prompt.display, false);
  return prompt.content;
}

test("missing config uses 20 → 15 → 10 defaults", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-whereami-default-intervals-"));
  try {
    const h = harness(undefined, dir);
    await h.emit("session_start");
    await h.emit("agent_start");
    assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 0\/20/);
    assert.equal(await h.decisions(19), undefined);
    assert.equal((await h.decisions(1))?.continue, true);
    assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 20\/35/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config intervals support 1..8 positive integers and load once per extension", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-whereami-custom-intervals-"));
  try {
    const file = join(dir, "whereami", "config.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ intervals: [3, 2] }));
    const h = harness(undefined, dir);
    writeFileSync(file, JSON.stringify({ intervals: [5] }));
    await h.emit("session_start");
    await h.emit("agent_start");
    assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 0\/3/);
    assert.equal(await h.decisions(2), undefined);
    assert.equal((await h.decisions(1))?.continue, true);
    assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 3\/5/);

    const reloaded = harness(undefined, dir);
    await reloaded.emit("session_start");
    await reloaded.emit("agent_start");
    assert.match(reloaded.widgets.get("pi-whereami")!.content[0], /Decisions: 0\/5/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid config falls back to the complete default schedule", async () => {
  const invalidConfigs = [
    "{",
    JSON.stringify({ intervals: [] }),
    JSON.stringify({ intervals: Array(9).fill(1) }),
    JSON.stringify({ intervals: [20, 0, 10] }),
    JSON.stringify({ intervals: [20, -1, 10] }),
    JSON.stringify({ intervals: [20, 1.5, 10] }),
    JSON.stringify({ intervals: [20, "10"] }),
  ];
  for (const content of invalidConfigs) {
    const dir = mkdtempSync(join(tmpdir(), "pi-whereami-invalid-intervals-"));
    try {
      const file = join(dir, "whereami", "config.json");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      const h = harness(undefined, dir);
      await h.emit("session_start");
      await h.emit("agent_start");
      assert.match(h.widgets.get("pi-whereami")!.content[0], /Decisions: 0\/20/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("missing reorient.md uses the built-in strategy and fixed protocol", async () => {
  const prompt = await injectedPrompt(harness());
  assert.match(prompt, /Re-orient before continuing/);
  assert.match(prompt, /What is the main uncertainty or hypothesis currently driving the work\?/);
  assert.match(prompt, /Has the recent work materially reduced that uncertainty or changed your understanding\?/);
  assert.match(prompt, /continuing mainly from momentum, local adjacency, or an outdated assumption\?/);
  assert.match(prompt, /would resolve the important uncertainty more directly, prefer it\./);
  assert.match(prompt, /If the current path remains the best path, keep it\./);
  assert.match(prompt, /call whereami_checkpoint exactly once/);
  assert.match(prompt, /short, single-line sentence per field/);
  assert.match(prompt, /rather than listing code identifiers/);
  assert.match(prompt, /Level .* Scope, State, Next/);
});

test("user strategy replaces the default, retains the protocol, and is loaded once per extension", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-whereami-user-prompt-"));
  try {
    const file = join(dir, "whereami", "reorient.md");
    mkdirSync(dirname(file));
    writeFileSync(file, "CUSTOM REORIENT");
    const h = harness(undefined, dir);
    writeFileSync(file, "Do whatever you want.");
    const prompt = await injectedPrompt(h);
    assert.match(prompt, /CUSTOM REORIENT/);
    assert.doesNotMatch(prompt, /Re-orient before continuing/);
    assert.match(prompt, /call whereami_checkpoint exactly once/);
    assert.match(prompt, /Level .* Scope, State, Next/);
    assert.equal(JSON.stringify(h.ctx.sessionManager.getBranch()).includes("CUSTOM REORIENT"), true);
    const replaced = await injectedPrompt(harness(undefined, dir));
    assert.match(replaced, /Do whatever you want/);
    assert.match(replaced, /call whereami_checkpoint exactly once/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("blank or unreadable reorient.md falls back without failing the agent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-whereami-fallback-"));
  try {
    const file = join(dir, "whereami", "reorient.md");
    mkdirSync(dirname(file));
    writeFileSync(file, " \n\t ");
    assert.match(await injectedPrompt(harness(undefined, dir)), /Re-orient before continuing/);
    rmSync(file);
    mkdirSync(file); // Reading a directory as a file fails even when tests run as root.
    assert.match(await injectedPrompt(harness(undefined, dir)), /Re-orient before continuing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision turns request one check; main model tool writes exactly one custom checkpoint and keeps working", async () => {
  const h = harness();
  assert.equal(h.eventNames().includes("context"), false);
  assert.equal(h.eventNames().includes("context_with_system"), false);
  assert.equal(h.tool.name, "whereami_checkpoint");
  assert.equal(h.tool.label, "Checkpoint");
  assert.match(h.tool.description, /checkpoint/i);
  await h.emit("session_start");
  await h.emit("message_start", { message: { role: "user" } });
  assert.equal(await h.decisions(11), undefined);
  const triggered = await h.decisions(1);
  assert.equal(triggered.continue, true);
  assert.equal(triggered.entries[0].customType, CHECK_TYPE);
  assert.deepEqual(triggered.entries[0].data, { stage: 1, unit: "decision" });
  assert.equal(triggered.entries[1].type, "custom_message");
  assert.equal(triggered.entries[1].customType, PROMPT_TYPE);
  assert.equal(triggered.entries[1].display, false);
  assert.match(triggered.entries[1].content, /Re-orient before continuing/);
  assert.match(triggered.entries[1].content, /whereami_checkpoint/);
  const branchAfterTrigger = h.ctx.sessionManager.getBranch();
  assert.equal(branchAfterTrigger.some((entry: any) => entry.customType === REQUEST_TYPE), false);
  assert.equal(branchAfterTrigger.filter((entry: any) => entry.customType === PROMPT_TYPE).length, 1);
  const response = await h.tool.execute("check-1", { level: "module", scope: "renderer", state: "dirty propagation is likely", next: "inspect invalidation" });
  const after = await h.boundary([{ role: "toolResult", toolCallId: "check-1", toolName: TOOL_NAME, isError: false, details: response.details }]);
  assert.deepEqual(after.entries.map((entry: any) => entry.type), ["custom_message"]);
  assert.equal(after.entries[0].customType, CHECKPOINT_TYPE);
  assert.equal(after.entries[0].display, true);
  assert.equal(after.continue, undefined); // Normal tool-follow-up, not a forced steering turn.
  const branch = h.ctx.sessionManager.getBranch();
  assert.equal(branch.filter((entry: any) => entry.customType === CHECKPOINT_TYPE).length, 1);
  assert.equal(branch.filter((entry: any) => entry.type === "context_edit").length, 0);
  assert.equal(branch.some((entry: any) => entry.type === "message" && entry.message.role === "assistant" &&
    entry.message.content.some((part: any) => part.name === TOOL_NAME)), true);
  assert.equal(branch.some((entry: any) => entry.type === "message" && entry.message.role === "toolResult" &&
    entry.message.toolName === TOOL_NAME), true);
  const projected = h.ctx.sessionManager.buildSessionContext().messages;
  assert.equal(projected.at(-1)?.role, "custom");
  assert.match(JSON.stringify(projected.at(-1)), /\[whereami checkpoint\]/);
  // History is only appended to: the checkpoint turn stays in the projection.
  assert.equal(projected.some((message: any) => message.role === "toolResult" && message.toolName === TOOL_NAME), true);
  assert.equal(projected.some((message: any) => message.role === "assistant" && message.content?.some((part: any) => part.name === TOOL_NAME)), true);
  assert.equal(JSON.stringify(branch).includes("Re-orient before continuing"), true);
  assert.equal(JSON.stringify(projected).includes("Re-orient before continuing"), true);
  assert.equal(await h.decisions(7), undefined);
  assert.equal((await h.decisions(1))?.continue, true); // next interval is 8
});

test("mixed checkpoint and task tool calls retain the whole task turn in context", async () => {
  const h = harness();
  await h.emit("session_start");
  assert.equal((await h.decisions(12))?.continue, true);
  const recorded = await h.tool.execute("sample", { level: "module", scope: "renderer", state: "dirty tracking", next: "inspect" });
  const after = await h.boundary([
    { toolName: TOOL_NAME, toolCallId: "sample", isError: false, details: recorded.details },
    { toolName: "read", toolCallId: "task", isError: false },
  ]);
  assert.deepEqual(after.entries.map((entry: any) => entry.type), ["custom_message"]);
  assert.deepEqual(restoreState(h.ctx.sessionManager.getBranch()), { stage: 1, decisionsSinceCheck: 1 });
  const context = h.ctx.sessionManager.buildSessionContext().messages;
  assert.equal(context.some((message: any) => message.role === "assistant" && message.content.some((part: any) => part.name === "read")), true);
  assert.equal(context.some((message: any) => message.role === "toolResult" && message.toolName === "read"), true);
  assert.equal(context.at(-1)?.role, "custom");
});

test("assistant text alongside a checkpoint keeps the turn intact without history cleanup", async () => {
  const h = harness();
  await h.emit("session_start");
  await h.decisions(12);
  const recorded = await h.tool.execute("sample", { level: "module", scope: "renderer", state: "dirty tracking", next: "inspect" });
  const result = { role: "toolResult", toolName: TOOL_NAME, toolCallId: "sample", isError: false, details: recorded.details };
  const after = await h.boundary([result], "completed", [
    { type: "text", text: "Task progress" },
    { type: "toolCall", name: TOOL_NAME, id: "sample", arguments: {} },
  ]);
  assert.deepEqual(after.entries.map((entry: any) => entry.type), ["custom_message"]);
  await h.decisions(8);
  const noIds = await h.emit("turn_end", {
    entries: [], outcome: "completed", toolResults: [result], messageEntryId: "missing", toolResultEntryIds: [],
    message: { role: "assistant", content: [{ type: "toolCall", name: TOOL_NAME, id: "sample", arguments: {} }] },
  });
  assert.deepEqual(noIds.entries.map((entry: any) => entry.type), ["custom_message"]);
});

test("required fields and invalid or interrupted checks never force a retry", async () => {
  const h = harness();
  assert.deepEqual(h.tool.parameters.required?.sort(), ["level", "next", "scope", "state"]);
  await h.emit("session_start");
  assert.equal((await h.decisions(12))?.continue, true);
  const malformed = await h.execute("bad", { level: "module", scope: "renderer", state: "x\ny", next: "inspect" });
  assert.equal(malformed.isError, true);
  assert.equal(malformed.details.checkpoint, undefined);
  const badBoundary = await h.boundary([{ toolName: TOOL_NAME, toolCallId: "bad", ...malformed }]);
  assert.equal(badBoundary, undefined);
  assert.equal(h.ctx.sessionManager.getBranch().some((entry: any) => entry.customType === CHECKPOINT_TYPE), false);
  assert.equal((await h.decisions(8))?.continue, true);
  const cancelled = await h.emit("agent_before_settle", { entries: [] });
  assert.equal(cancelled.entries[0].customType, PROMPT_CANCELLED_TYPE);
  assert.equal(await h.boundary([]), undefined);
});

test("bad fields and failed checks do not interrupt the task; user resets at deep stage", async () => {
  const h = harness();
  await h.emit("session_start");
  for (const n of [12, 8, 6, 4]) {
    assert.equal((await h.decisions(n))?.continue, true);
    const malformed = await h.execute("bad", { scope: "renderer" });
    assert.equal(malformed.isError, true);
    assert.equal(malformed.details.checkpoint, undefined);
    assert.equal(await h.boundary([{ role: "toolResult", toolName: TOOL_NAME, ...malformed }]), undefined);
    assert.equal(h.ctx.sessionManager.getBranch().some((entry: any) => entry.customType === CHECKPOINT_TYPE), false);
  }
  // A failed sampling turn (no tool called) is allowed to finish normally.
  assert.equal((await h.decisions(4))?.continue, true);
  assert.equal(await h.boundary([]), undefined);
  h.setPendingMessages(true);
  assert.equal(await h.decisions(12), undefined); // old run, before queued input is delivered
  h.setPendingMessages(false);
  await h.emit("message_start", { message: { role: "user" } });
  assert.equal(await h.decisions(11), undefined);
  await h.emit("message_start", { message: { role: "custom" } });
  assert.equal((await h.decisions(1))?.continue, true); // custom is not a reset
});

test("handled input does not suppress checks or reset the counting interval", async () => {
  const h = harness();
  await h.emit("session_start");
  assert.equal(await h.decisions(11), undefined);
  await h.emit("input", { source: "interactive", text: ":status" }); // another extension handles it
  assert.equal((await h.decisions(1))?.continue, true);
});

test("provider error turns do not count as decisions or force sampling", async () => {
  const h = harness();
  await h.emit("session_start");
  assert.equal(await h.decisions(11, "error"), undefined);
  assert.equal(await h.decisions(11, "aborted"), undefined);
  assert.equal(await h.decisions(11), undefined);
  assert.equal((await h.decisions(1))?.continue, true);
});

test("one large parallel batch is one decision, including failed tool results", async () => {
  const h = harness();
  await h.emit("session_start");
  assert.equal(await h.boundary(h.actions(20)), undefined);
  assert.deepEqual(restoreState(h.ctx.sessionManager.getBranch()), { stage: 0, decisionsSinceCheck: 1 });
  assert.equal(await h.decisions(10), undefined);
  assert.equal((await h.boundary([{ toolName: "read", isError: true }]))?.continue, true);
  assert.deepEqual(restoreState(h.ctx.sessionManager.getBranch()), { stage: 1, decisionsSinceCheck: 0 });
});

test("status-only responses and ordinary text count; final answers do not force continuation", async () => {
  const h = harness();
  await h.emit("session_start");
  assert.equal(await h.decisions(10), undefined);
  assert.equal(await h.boundary([{ toolName: "get_context_usage" }]), undefined);
  assert.equal(await h.boundary([], "completed", [{ type: "text", text: "Finished the task." }]), undefined);
  assert.deepEqual(restoreState(h.ctx.sessionManager.getBranch()), { stage: 0, decisionsSinceCheck: 12 });
  assert.equal(h.ctx.sessionManager.getBranch().some((entry: any) => entry.customType === CHECK_TYPE), false);
  // If another extension legitimately continues the task, the next safe tool
  // boundary may consume the due interval; no stage was consumed by the final.
  assert.equal((await h.boundary([{ toolName: "status" }]))?.continue, true);
});

test("trigger checks exempt requested text on resume with the persisted prompt", async () => {
  const h = harness();
  await h.emit("session_start");
  await h.decisions(12);
  const after = await h.boundary([], "completed", [{ type: "text", text: "No checkpoint provided." }]);
  assert.equal(after, undefined);
  const branch = h.ctx.sessionManager.getBranch();
  assert.equal(branch.filter((entry: any) => entry.customType === PROMPT_TYPE).length, 1);
  assert.equal(branch.filter((entry: any) => entry.customType === CHECKPOINT_TYPE).length, 0);
  assert.deepEqual(restoreState(branch), { stage: 1, decisionsSinceCheck: 0 });
  const resumed = harness(h.ctx.sessionManager);
  await resumed.emit("session_start");
  assert.equal(await resumed.decisions(7), undefined);
  assert.equal((await resumed.decisions(1))?.continue, true);
});

test("requested mixed work counts once even when the checkpoint is missing or invalid", async () => {
  for (const sample of [[], [{ toolName: TOOL_NAME, details: { checkpoint: undefined } }]]) {
    const h = harness();
    await h.emit("session_start");
    await h.decisions(12);
    const after = await h.boundary([...sample, ...h.actions(20)]);
    assert.equal(after?.continue, undefined);
    assert.deepEqual(restoreState(h.ctx.sessionManager.getBranch()), { stage: 1, decisionsSinceCheck: 1 });
    assert.equal(await h.decisions(6), undefined);
    assert.equal((await h.decisions(1))?.continue, true);
  }
});

test("a prompt left dangling by a crash is cancelled on resume so replay matches live counting", async () => {
  const h = harness();
  await h.emit("session_start");
  await h.decisions(12);
  const branchAtCrash = h.ctx.sessionManager.getBranch();
  assert.equal(branchAtCrash.at(-1)?.customType, PROMPT_TYPE);
  const resumed = harness(h.ctx.sessionManager);
  await resumed.emit("session_start");
  assert.equal(resumed.ctx.sessionManager.getBranch().some((entry: any) => entry.customType === PROMPT_CANCELLED_TYPE), true);
  assert.equal(await resumed.boundary([], "completed", [{ type: "text", text: "Continuing the main task." }]), undefined);
  assert.deepEqual(restoreState(resumed.ctx.sessionManager.getBranch()), { stage: 1, decisionsSinceCheck: 1 });
});

test("interrupting collection before a response does not exempt the next main-task response", async () => {
  const h = harness();
  await h.emit("session_start");
  await h.decisions(12);
  const settled = await h.emit("agent_before_settle", { entries: [] });
  assert.equal(settled.entries[0].customType, PROMPT_CANCELLED_TYPE);
  const resumed = harness(h.ctx.sessionManager);
  await resumed.emit("session_start");
  assert.equal(await resumed.boundary([], "completed", [{ type: "text", text: "Continuing the main task." }]), undefined);
  assert.deepEqual(restoreState(h.ctx.sessionManager.getBranch()), { stage: 1, decisionsSinceCheck: 1 });
  assert.equal(await resumed.decisions(6), undefined);
  assert.equal((await resumed.decisions(1))?.continue, true);
});

test("pending input suppresses checks while keeping decision replay consistent", async () => {
  const h = harness();
  await h.emit("session_start");
  await h.decisions(11);
  h.setPendingMessages(true);
  assert.equal(await h.decisions(1), undefined);
  assert.deepEqual(restoreState(h.ctx.sessionManager.getBranch()), { stage: 0, decisionsSinceCheck: 12 });
  // Real delivery resets the interval, unlike custom messages.
  const user = { role: "user", content: [{ type: "text", text: "new task" }], timestamp: Date.now() };
  h.ctx.sessionManager.appendMessage(user);
  await h.emit("message_start", { message: user });
  h.setPendingMessages(false);
  assert.deepEqual(restoreState(h.ctx.sessionManager.getBranch()), { stage: 0, decisionsSinceCheck: 0 });
  assert.equal(await h.decisions(11), undefined);
  assert.equal((await h.decisions(1))?.continue, true);
});

test("an older session's tool loadout activates the plugin; later unavailability cannot interrupt the task", async () => {
  const h = harness();
  h.setToolAvailable(false);
  await h.emit("session_start");
  assert.equal((await h.decisions(12))?.continue, true);
  await h.emit("message_start", { message: { role: "user" } });
  h.setToolAvailable(false);
  assert.equal(await h.decisions(12), undefined);
  h.setToolAvailable(true);
  assert.equal((await h.decisions(1))?.continue, true);
});

test("resuming a session keeps trigger checks and prompts on their own branch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-whereami-cleanup-"));
  try {
    const manager = SessionManager.create(dir, dir);
    const h = harness(manager);
    await h.emit("session_start");
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "task" }], timestamp: Date.now() });
    assert.equal((await h.decisions(12))?.continue, true);
    const anchor = manager.getLeafId();
    const recorded = await h.tool.execute("sample", { level: "module", scope: "renderer", state: "dirty tracking", next: "inspect" });
    await h.boundary([{ toolName: TOOL_NAME, toolCallId: "sample", details: recorded.details }]);
    const path = manager.getSessionFile()!;
    const resumed = SessionManager.open(path);
    assert.equal(resumed.getBranch().filter((entry: any) => entry.type === "context_edit").length, 0);
    assert.equal(resumed.getBranch().filter((entry: any) => entry.customType === CHECK_TYPE).length, 1);
    assert.equal(resumed.getBranch().filter((entry: any) => entry.customType === PROMPT_TYPE).length, 1);
    const messages = resumed.buildSessionContext().messages;
    assert.equal(messages.some((msg: any) => msg.role === "assistant" && msg.content.some((part: any) => part.name === TOOL_NAME)), true);
    assert.equal(messages.some((msg: any) => msg.role === "toolResult" && msg.toolName === TOOL_NAME), true);
    assert.equal(messages.at(-1)?.role, "custom");
    const resumedHarness = harness(resumed);
    await resumedHarness.emit("session_start");
    assert.equal(await resumedHarness.decisions(7), undefined);
    assert.equal((await resumedHarness.decisions(1))?.continue, true);
    resumed.branch(anchor);
    const sibling = harness(resumed);
    await sibling.emit("session_tree");
    assert.equal(resumed.getBranch().some((entry: any) => entry.customType === CHECKPOINT_TYPE), false);
    assert.equal(resumed.getBranch().some((entry: any) => entry.type === "context_edit"), false);
    assert.equal((await sibling.decisions(8))?.continue, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session file resume and branch keep the checkpoint in history without polluting sibling branches", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-whereami-"));
  try {
    const manager = SessionManager.create(dir, dir);
    // PI flushes a session file only once it contains a real assistant response.
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Work in progress" }], timestamp: Date.now(), stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } } as any);
    const anchor = manager.appendCustomMessageEntry("anchor", "other context", true);
    const checkpoint = manager.appendCustomMessageEntry(CHECKPOINT_TYPE, "[whereami checkpoint]\n\nLevel: module\nScope: renderer\nState: likely invalidation\nNext: inspect boundary", true);
    const path = manager.getSessionFile()!;
    const resumed = SessionManager.open(path);
    assert.equal(resumed.getBranch().some((entry: any) => entry.id === checkpoint), true);
    assert.equal(resumed.buildSessionContext().messages.at(-1)?.role, "custom");
    resumed.branch(anchor);
    assert.equal(resumed.getBranch().some((entry: any) => entry.id === checkpoint), false);
    resumed.appendCustomMessageEntry(CHECKPOINT_TYPE, "[whereami checkpoint]\n\nLevel: file\nScope: second branch\nState: unknown\nNext: inspect", true);
    assert.equal(resumed.getBranch().some((entry: any) => entry.id === checkpoint), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
