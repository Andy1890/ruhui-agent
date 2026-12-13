import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSchema, validateConfig } from "./config-validate.mjs";
import { approvalHash } from "pub.rh.agent.core/approval-node";
import { assembleContext, createSession, createTurn, canonical, discoverGuidance, discoverInstructions, guidancePath, inspectMemoryText, openRollout, presentGuidance, ruleMatchesPath, runLoop } from "pub.rh.agent.core";
import { nodeInstructionSource } from "pub.rh.agent.core/context-node";
import { nodeProcessAlive, nodeSessionFiles } from "pub.rh.agent.core/rollout-node";
import { createScriptedProvider } from "pub.rh.agent.providers";
import { nodeOpenAIProvider } from "pub.rh.agent.providers/openai-node";
import { containPath, resolveSandboxBackend } from "pub.rh.agent.sandbox";
import { nodePathLook } from "pub.rh.agent.sandbox/path-jail-node";
import { nodeSandboxProbe } from "pub.rh.agent.sandbox/probe-node";
import { connectHub } from "pub.rh.agent.mcp/hub-node";
import { bridgeTools, createBridgeHandlers, createMemoryHandlers, createPlanHandlers, createSkillHandlers, delegateTaskTool, executeToolBatch, findRegisteredTool, interpretSkillAnswer, isSkillName, memoryTool, mergeBridgeLimits, mergeMode, parseHooksConfig, phase0Tools, planDelegation, presentTools, proposeSkillTool, resolveDeferredCall, runHookEvent, runPreToolUse } from "pub.rh.agent.tools";
import { nodeCommandRunner, nodeCommandTools } from "pub.rh.agent.tools/command-node";
import { nodeFileTools } from "pub.rh.agent.tools/files-node";
import { completedWriteKeys, exitCodeFor, renderApprovalPrompt, renderDoctor, renderRun, renderRunClosing, renderRunHeader, renderShownTool, runtimeVersion, sdkEventsFor, skippedWriteResult, writeTarget } from "./dist/index.js";
import { streamSubprocess } from "./subprocess-node.mjs";

const schema = loadSchema(fileURLToPath(new URL("./schema/config.schema.json", import.meta.url)));
const budgetKeys = ["maxModelCalls", "maxToolCalls", "maxInputTokens", "maxOutputTokens", "wallClockMs"];

export async function executeCommand(command, options) {
  const io = {
    cwd: options.cwd,
    env: options.env ?? {},
    pid: options.pid,
    signal: options.signal,
    home: homeDirectory(options.env ?? {}),
    source: nodeInstructionSource(),
    stdout: options.stdout,
    approve: options.approve,
  };
  try {
    if (command.kind === "doctor") {
      return doctor(command, io);
    }
    if (command.kind === "run") {
      return await runTask(command, io);
    }
    if (command.kind === "resume") {
      return await resumeTask(command, io);
    }
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : "运行失败。";
    return fail(1, message);
  }
  return fail(2, "用法错误。");
}

function doctor(command, io) {
  const workspace = workspaceRoot(io.cwd, io.home, io.source);
  const configs = loadConfigs(io.home, workspace);
  if (!configs.ok) {
    return fail(2, configs.text);
  }
  const mode = mergeMode({ cli: command.mode, user: configs.user.mode, project: configs.project.mode });
  if (!mode.ok) {
    return fail(2, mode.text);
  }
  return output(0, renderDoctor({
    version: runtimeVersion,
    workspaceRoot: workspace,
    mode: mode.mode,
    sandbox: configuredSandbox(configs),
  }));
}

async function runTask(command, io) {
  const workspace = workspaceRoot(io.cwd, io.home, io.source);
  const placed = rejectHomeInside(workspace, io.home);
  if (!placed.ok) {
    return placed;
  }
  const configs = loadConfigs(io.home, workspace);
  if (!configs.ok) {
    return fail(2, configs.text);
  }
  const mode = mergeMode({ cli: command.mode, user: configs.user.mode, project: configs.project.mode });
  if (!mode.ok) {
    return fail(2, mode.text);
  }
  const hub = await connectHub(configs);
  if (!hub.ok) {
    return fail(1, hub.text);
  }
  try {
    const provider = createProvider(io.env, configs);
    if (!provider.ok) {
      return fail(provider.exitCode, provider.text);
    }
    const sessionId = command.sessionId ?? newId("ses_");
  const created = createSession({
    id: sessionId,
    workspaceRoot: workspace,
    createdAt: timestamp(),
    runtimeVersion,
  });
  if (!created.ok) {
    return fail(1, "无法创建会话。");
  }
  const files = nodeSessionFiles(path.join(io.home, "sessions", sessionId));
  files.write("meta.json", `${JSON.stringify(created.value)}\n`);
    const budget = budgetFor(command, configs);
    const rendered = await executeTurn({
      io,
      files,
      provider: provider.provider,
      workspace,
      sessionId,
      mode: mode.mode,
      budget,
      task: command.task,
      prior: [],
      resumedFrom: undefined,
      approve: io.approve,
      stdout: io.stdout,
      catalog: hub.tools,
      callMcp: hub.call.bind(hub),
      bridgeLimits: mergeBridgeLimits(configs.user, configs.project),
      namedSkills: command.skills ?? [],
      sandbox: configuredSandbox(configs),
    });
    return withWarnings(rendered, hub.warnings);
  } finally {
    await hub.close();
  }
}

async function resumeTask(command, io) {
  const files = nodeSessionFiles(path.join(io.home, "sessions", command.sessionId));
  const raw = files.read("meta.json");
  if (raw === null) {
    return fail(1, "找不到会话。");
  }
  let meta;
  try {
    meta = JSON.parse(raw);
  } catch {
    return fail(1, "会话无法读取。");
  }
  if (!meta || meta.id !== command.sessionId || typeof meta.workspaceRoot !== "string" || meta.workspaceRoot.trim() === "") {
    return fail(1, "会话无法读取。");
  }
  const workspace = path.resolve(meta.workspaceRoot);
  const placed = rejectHomeInside(workspace, io.home);
  if (!placed.ok) {
    return placed;
  }
  const configs = loadConfigs(io.home, workspace);
  if (!configs.ok) {
    return fail(2, configs.text);
  }
  const provider = createProvider(io.env, configs);
  if (!provider.ok) {
    return fail(provider.exitCode, provider.text);
  }
  const rollout = openSession(files, command.sessionId, io);
  if (!rollout.ok) {
    return rollout;
  }
  try {
    const events = rollout.handle.read.events;
    const pending = pendingApproval(events);
    if (pending) {
      return output(3, pendingText(pending.payload));
    }
    const started = [...events].reverse().find((event) => event.type === "turn.started");
    if (!started || events.length === 0) {
      return fail(1, "轨迹无法恢复。");
    }
    const payload = started.payload;
    const hub = await connectHub(configs);
    if (!hub.ok) {
      return fail(1, hub.text);
    }
    try {
      const rendered = await executeTurn({
        io,
        files,
        rollout: rollout.handle,
        provider: provider.provider,
        workspace,
        sessionId: command.sessionId,
        mode: payload.mode,
        budget: payload.budget,
        task: payload.input.text,
        prior: events,
        resumedFrom: events[events.length - 1].seq,
        approve: io.approve,
        stdout: io.stdout,
        catalog: hub.tools,
        callMcp: hub.call.bind(hub),
        bridgeLimits: mergeBridgeLimits(configs.user, configs.project),
        sandbox: configuredSandbox(configs),
      });
      return withWarnings(rendered, hub.warnings);
    } finally {
      await hub.close();
    }
  } finally {
    if (rollout.handle) {
      rollout.handle.release();
    }
  }
}

async function executeTurn(input) {
  const turn = createTurn({
    id: typeof input.turnId === "string" && input.turnId !== "" ? input.turnId : newId("trn_"),
    sessionId: input.sessionId,
    input: { text: input.task },
    mode: input.mode,
    budget: input.budget,
  });
  if (!turn.ok) {
    return fail(1, "无法创建本轮。");
  }
  const ownsRollout = input.rollout === undefined;
  const opened = ownsRollout ? openSession(input.files, input.sessionId, input.io) : { ok: true, handle: input.rollout };
  if (!opened.ok) {
    return opened;
  }
  const sandbox = input.sandbox ?? "path-jail";
  const printer = input.stdout
    ? createTranscriptWriter(input.stdout, {
      sessionId: input.sessionId,
      workspaceRoot: input.workspace,
      mode: input.mode,
      sandbox,
      resumedFrom: input.resumedFrom,
      turnId: turn.value.id,
    })
    : null;
  const rollout = { ok: true, handle: printer ? transcriptRollout(opened.handle, printer) : observeRollout(opened.handle, input.onEvent) };
  try {
    const guidance = discoverGuidance({
      home: input.io.home,
      workspace: input.workspace,
      source: input.io.source,
      namedSkills: input.namedSkills ?? [],
    });
    const presented = presentGuidance(guidance);
    const registeredTools = [...phase0Tools, proposeSkillTool, memoryTool, delegateTaskTool, ...(input.catalog ?? [])];
    const memoryPath = path.join(input.workspace, ".ruhui", "memory", "MEMORY.md");
    const assembled = assembleContext({
      profile: input.provider.profile,
      os: process.platform === "win32" ? "windows" : process.platform,
      workspaceRoot: input.workspace,
      date: timestamp().slice(0, 10),
      network: false,
      sandbox,
      instructions: discoverInstructions({
        homeFile: path.join(input.io.home, "RUHUI.md"),
        cwd: input.workspace,
        source: input.io.source,
      }).files,
      always: presented.always,
      skillIndex: presented.skillIndex,
      ruleIndex: presented.ruleIndex,
      memory: inspectMemoryText(memoryPath.replaceAll("\\", "/"), input.io.source.read(memoryPath)),
      tools: presentTools(registeredTools, {
        contextWindow: input.provider.profile.contextWindow,
        maxCount: input.bridgeLimits?.maxCount ?? 40,
        maxSchemaPercent: input.bridgeLimits?.maxSchemaPercent ?? 10,
        authorized: input.authorized,
      }).tools,
      budget: input.budget.maxToolCalls === undefined ? undefined : { toolCalls: 0, maxToolCalls: input.budget.maxToolCalls },
      userText: input.task,
    });
    if (typeof input.inspectContext === "function") {
      input.inspectContext(assembled.system);
    }
    const loaded = loadHooks(input.io.home, input.workspace, input.io.source);
    if (!loaded.ok) {
      return fail(1, loaded.text);
    }
    const hookContext = {
      hooks: loaded.hooks,
      sessionId: input.sessionId,
      cwd: input.workspace,
      runner: nodeCommandRunner(),
      resolve: (requested) => allowHookPath(input.workspace, input.io.home, requested),
    };
    await runHookEvent({ ...hookContext, event: "SessionStart" });
    const ledger = input.ledger ?? {
      toolCalls: Array.isArray(input.prior) ? input.prior.filter((event) => event.type === "tool.finished").length : 0,
    };
    const depth = input.depth ?? 1;
    let result;
    try {
      result = await runLoop({
        turn: turn.value,
        provider: input.provider,
        tools: toolExecutor(input.mode, input.workspace, input.io.home, completedWriteKeys(input.prior), input.io.env, grantsFrom(input.prior), input.catalog ?? [], input.callMcp, input.authorized, guidance, hookContext, sandbox, (call) => spawnChild(input, call, registeredTools, depth, ledger)),
        rollout: rollout.handle,
        signal: input.io.signal,
        now: timestamp,
        ledger,
        context: { system: assembled.system },
        approve: input.approve,
        observe: { preCompact: () => runHookEvent({ ...hookContext, event: "PreCompact" }) },
      });
    } finally {
      await runHookEvent({ ...hookContext, event: "TurnEnd" });
    }
    if (printer) {
      printer.finish(result.text, result.stop);
      return { exitCode: result.exitCode, stdout: "", stderr: "", text: result.text };
    }
    return { ...output(result.exitCode, renderRun({
      sessionId: input.sessionId,
      workspaceRoot: input.workspace,
      mode: input.mode,
      sandbox,
      tools: shownTools(rollout.handle.read.events, turn.value.id),
      text: result.text,
      stop: result.stop,
      resumedFrom: input.resumedFrom,
    })), text: result.text };
  } finally {
    if (ownsRollout) {
      rollout.handle.release();
    }
  }
}

function observeRollout(handle, onEvent) {
  if (!onEvent) {
    return handle;
  }
  return {
    get read() {
      return handle.read;
    },
    append(input) {
      const written = handle.append(input);
      if (written.ok) {
        for (const event of sdkEventsFor(written.value)) {
          onEvent(event);
        }
      }
      return written;
    },
    release() {
      handle.release();
    },
  };
}

function transcriptRollout(handle, printer) {
  return {
    get read() {
      return handle.read;
    },
    append(input) {
      const written = handle.append(input);
      if (written.ok) {
        printer.observe(written.value);
      }
      return written;
    },
    release() {
      handle.release();
    },
  };
}

function createTranscriptWriter(stream, meta) {
  const started = new Map();
  const parts = [renderRunHeader(meta)];
  let flushed = 0;
  let asked = false;
  let endedWithNewline = false;
  function flush(endNewline) {
    if (flushed < parts.length) {
      const chunk = parts.slice(flushed).join("\n\n");
      const prefix = flushed === 0 ? "" : endedWithNewline ? "\n" : "\n\n";
      stream.write(prefix + chunk);
      flushed = parts.length;
      endedWithNewline = false;
    }
    if (endNewline && !endedWithNewline) {
      stream.write("\n");
      endedWithNewline = true;
    }
  }
  return {
    observe(event) {
      if (event.turnId !== meta.turnId) {
        return;
      }
      if (event.type === "tool.started") {
        started.set(event.payload.callId, event.payload.arguments ?? {});
        return;
      }
      if (event.type === "approval.requested") {
        parts.push(renderApprovalPrompt(event.payload));
        asked = true;
        flush(true);
        return;
      }
      if (event.type === "tool.finished") {
        const line = shownLine(event, started);
        if (line !== "") {
          parts.push(line);
        }
      }
    },
    finish(text, stop) {
      const closing = renderRunClosing(meta.sessionId, text, stop);
      if (asked && stop === "approval_denied") {
        stream.write(`${closing}\n`);
        return;
      }
      if (asked && (closing === "" || closing.startsWith("需要审批"))) {
        flush(true);
        return;
      }
      if (closing !== "") {
        parts.push(closing);
      }
      flush(true);
    },
  };
}

function shownLine(event, started) {
  const known = started.has(event.payload.callId);
  if (!known && event.payload.result?.status === "denied") {
    return "";
  }
  return renderShownTool({
    name: event.payload.name,
    arguments: started.get(event.payload.callId) ?? {},
    status: event.payload.result?.status ?? "",
    text: visibleText(event.payload.result ?? {}),
  });
}

export class Agent {
  constructor(options = {}) {
    this.options = options;
  }

  async run(task) {
    let completed = null;
    let requested = null;
    let approval = null;
    let approvalOpen = false;
    let deniedText = "";
    let sessionId = "";
    for await (const event of this.stream(task)) {
      sessionId = event.sessionId;
      if (event.type === "turn.completed") {
        completed = event;
      }
      if (event.type === "user.requested") {
        requested = event;
      }
      if (event.type === "approval.requested") {
        approval = event;
        approvalOpen = true;
      }
      if (event.type === "approval.responded" && approval && event.callId === approval.callId) {
        approvalOpen = false;
      }
      if (event.type === "tool.finished" && !approvalOpen && event.result?.status === "denied") {
        const hint = event.result.correctiveHint;
        if (typeof hint === "string" && hint !== "") {
          deniedText = hint;
        }
      }
    }
    if (requested && !completed) {
      return { text: requested.question, sessionId, status: "waiting_user", exitCode: 3 };
    }
    if (approval && approvalOpen && !completed) {
      return { text: approval.summary, sessionId, status: "waiting_approval", exitCode: 3 };
    }
    if (!approvalOpen && !completed && deniedText !== "") {
      return { text: deniedText, sessionId, status: "approval_denied", exitCode: 3 };
    }
    if (!completed) {
      return { text: "", sessionId, status: "failed", exitCode: 1 };
    }
    return { text: completed.text, sessionId, status: completed.status, exitCode: exitCodeFor(completed.status) };
  }

  async *stream(task) {
    if (this.options.transport === "subprocess") {
      yield* streamSubprocess(this.options, task);
      return;
    }
    const queue = [];
    let notify = () => {};
    let finished = false;
    let failure = null;
    const pending = runObserved(this.options, task, (event) => {
      queue.push(event);
      notify();
    }).then(
      () => {
        finished = true;
        notify();
      },
      (error) => {
        failure = error;
        finished = true;
        notify();
      },
    );
    while (queue.length > 0 || !finished) {
      if (queue.length === 0) {
        await new Promise((resolve) => {
          notify = resolve;
        });
        continue;
      }
      yield queue.shift();
    }
    await pending;
    if (failure) {
      throw failure;
    }
  }
}

async function runObserved(options, task, onEvent) {
  if (typeof task !== "string" || task.trim() === "") {
    throw new Error("任务不能为空。");
  }
  const env = options.env ?? {};
  const home = typeof options.home === "string" && options.home.trim() !== "" ? path.resolve(options.home) : homeDirectory(env);
  const source = nodeInstructionSource();
  if (typeof options.workspace !== "string" || options.workspace.trim() === "") {
    throw new Error("需要工作区。");
  }
  const workspace = workspaceRoot(options.workspace, home, source);
  const placed = rejectHomeInside(workspace, home);
  if (!placed.ok) {
    throw new Error(placed.stderr.trim());
  }
  const configs = loadConfigs(home, workspace);
  if (!configs.ok) {
    throw new Error(configs.text);
  }
  const mode = mergeMode({ cli: options.mode, user: configs.user.mode, project: configs.project.mode });
  if (!mode.ok) {
    throw new Error(mode.text);
  }
  const hub = await connectHub(configs);
  if (!hub.ok) {
    throw new Error(hub.text);
  }
  try {
  const provider = Array.isArray(options.script)
    ? { ok: true, provider: createScriptedProvider(options.script) }
    : createProvider(env, configs);
  if (!provider.ok) {
    throw new Error(provider.text);
  }
  const sessionId = options.sessionId ?? newId("ses_");
  const created = createSession({
    id: sessionId,
    workspaceRoot: workspace,
    createdAt: timestamp(),
    runtimeVersion,
  });
  if (!created.ok) {
    throw new Error("无法创建会话。");
  }
  const files = nodeSessionFiles(path.join(home, "sessions", sessionId));
  const prior = Array.isArray(options.prior) ? options.prior : [];
  if (prior.length === 0) {
    files.write("meta.json", `${JSON.stringify(created.value)}\n`);
  }
  const io = { env, pid: process.pid, signal: options.signal, home, source };
  let owned = null;
  if (prior.length > 0) {
    const opened = openSession(files, sessionId, io);
    if (!opened.ok) {
      throw new Error((opened.stderr ?? "轨迹无法恢复。").trim());
    }
    owned = opened.handle;
  }
  try {
    const rendered = await executeTurn({
      io,
      files,
      rollout: owned ?? undefined,
      provider: provider.provider,
      workspace,
      sessionId,
      turnId: options.turnId,
      mode: mode.mode,
      budget: budgetFor({ maxToolCalls: options.budget?.maxToolCalls }, configs),
      approve: options.approve,
      task,
      prior,
      resumedFrom: options.resumedFrom,
      onEvent,
      catalog: hub.tools,
      callMcp: hub.call.bind(hub),
      bridgeLimits: mergeBridgeLimits(configs.user, configs.project),
      namedSkills: options.skills ?? [],
      inspectContext: options.inspectContext,
      authorized: options.authorized,
      sandbox: configuredSandbox(configs),
    });
    if (rendered.stderr) {
      throw new Error(rendered.stderr.trim());
    }
    return rendered;
  } finally {
    if (owned) {
      owned.release();
    }
  }
  } finally {
    await hub.close();
  }
}

function grantsFrom(events) {
  const grants = [];
  for (const event of events ?? []) {
    if (event.type !== "approval.responded" || event.payload?.decision !== "allow_session") {
      continue;
    }
    if (typeof event.payload.name === "string" && typeof event.payload.hash === "string") {
      grants.push({ tool: event.payload.name, hash: event.payload.hash, decision: "allow_session" });
    }
  }
  return grants;
}

function rememberGrant(grants, grant) {
  if (!grant || grant.decision !== "allow_session") {
    return;
  }
  if (grants.some((item) => item.tool === grant.tool && item.hash === grant.hash)) {
    return;
  }
  grants.push({ tool: grant.tool, hash: grant.hash, decision: "allow_session" });
}

function grantsFor(grants, call, grant) {
  const list = grants.map((item) => ({ ...item }));
  if (grant && grant.tool === call.name) {
    list.push({ tool: grant.tool, hash: grant.hash, decision: grant.decision });
  }
  return list;
}

function pendingApproval(events) {
  const answered = new Set();
  for (const event of events) {
    if (event.type === "approval.responded" && typeof event.payload?.callId === "string") {
      answered.add(event.payload.callId);
    }
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type === "approval.requested" && !answered.has(event.payload.callId)) {
      return event;
    }
  }
  return null;
}

function pendingText(payload) {
  const args = payload.arguments ?? {};
  const head = Array.isArray(args.args)
    ? `${payload.name} args=${JSON.stringify(args.args)}`
    : typeof args.path === "string" && args.path !== ""
      ? `${payload.name} path=${args.path}`
      : payload.name;
  return [`需要审批 ${head}`, `  权限 ${payload.permission}`, `  哈希 ${payload.hash}`, `  摘要 ${payload.summary}`, "审批仍挂起。"].join("\n");
}

function approvalRequest(call, hash, catalog) {
  const tool = findRegisteredTool(call.name, catalog);
  const permissions = tool?.permissions ?? [];
  const permission = permissions.includes("write")
    ? "write"
    : permissions.includes("execute")
      ? "execute"
      : permissions.includes("network")
        ? "network"
        : "read";
  const path = typeof call.arguments.path === "string" && call.arguments.path !== ""
    ? call.arguments.path
    : call.name === "memory" && typeof call.arguments.topic === "string"
      ? String(call.arguments.topic)
      : ".";
  const args = Array.isArray(call.arguments.args) ? call.arguments.args.join(" ") : call.name;
  const summary = call.name === "memory" && call.arguments.action === "append"
    ? `追加记忆 ${path}`
    : permission === "write"
      ? `写入 ${path}`
      : permission === "execute"
        ? `执行 ${args}`
        : permission === "network"
          ? "使用网络"
          : call.name;
  return {
    callId: call.callId,
    name: call.name,
    arguments: call.arguments,
    canonical: canonical(call.arguments),
    path,
    permission,
    hash,
    summary,
  };
}

function configuredSandbox(configs) {
  const project = configs.project.sandbox && typeof configs.project.sandbox.backend === "string"
    ? configs.project.sandbox.backend
    : undefined;
  const user = configs.user.sandbox && typeof configs.user.sandbox.backend === "string"
    ? configs.user.sandbox.backend
    : undefined;
  return resolveSandboxBackend(project ?? user ?? "auto", nodeSandboxProbe());
}

async function spawnChild(parent, call, registeredTools, depth, ledger) {
  const task = typeof call.arguments.task === "string" ? call.arguments.task.trim() : "";
  if (task === "") {
    return bridgeError("delegate_task 需要 task。");
  }
  const requestedTools = Array.isArray(call.arguments.tools)
    ? call.arguments.tools.filter((name) => typeof name === "string")
    : undefined;
  const requestedBudget = call.arguments.budget;
  const requestedToolCalls = requestedBudget && typeof requestedBudget.maxToolCalls === "number"
    ? requestedBudget.maxToolCalls
    : undefined;
  const parentTools = parentToolNames(registeredTools, parent.authorized);
  const planned = planDelegation({
    depth,
    parentTools,
    requestedTools,
    maxToolCalls: parent.budget?.maxToolCalls,
    spentToolCalls: ledger.toolCalls ?? 0,
    requestedToolCalls,
  });
  if (!planned.ok) {
    return bridgeError(planned.hint);
  }
  const sessionId = newId("ses_");
  const created = createSession({
    id: sessionId,
    workspaceRoot: parent.workspace,
    createdAt: timestamp(),
    runtimeVersion,
  });
  if (!created.ok) {
    return bridgeError("无法创建子会话。");
  }
  const files = nodeSessionFiles(path.join(parent.io.home, "sessions", sessionId));
  files.write("meta.json", `${JSON.stringify({ ...created.value, parentSessionId: parent.sessionId, depth: planned.depth })}\n`);
  const budget = { ...(parent.budget ?? {}) };
  if (planned.maxToolCalls !== undefined) {
    budget.maxToolCalls = planned.maxToolCalls;
  }
  const rendered = await executeTurn({
    ...parent,
    files,
    rollout: undefined,
    stdout: undefined,
    sessionId,
    task,
    prior: [],
    resumedFrom: undefined,
    turnId: undefined,
    depth: planned.depth,
    authorized: planned.tools,
    budget,
    ledger,
    inspectContext: undefined,
  });
  const text = typeof rendered.text === "string" && rendered.text !== "" ? rendered.text : (rendered.stderr ?? "").trim();
  if (rendered.exitCode !== 0) {
    return bridgeError(text === "" ? "子任务失败。" : text);
  }
  return {
    status: "ok",
    content: [{ type: "text", text }],
    artifacts: [],
    sideEffects: [],
  };
}

function parentToolNames(tools, authorized) {
  const names = tools.map((tool) => tool.name);
  if (!Array.isArray(authorized)) {
    return names;
  }
  const allow = new Set(authorized);
  return names.filter((name) => allow.has(name));
}

function toolExecutor(mode, workspace, home, priorKeys, env, sessionGrants, catalog, callMcp, authorized, guidance, hookContext, sandbox, spawn) {
  const plan = { steps: [] };
  const readable = presentGuidance(guidance ?? { skills: [], rules: [] }).readable;
  const files = nodeFileTools(workspace, undefined, {
    readExact(requested) {
      const wanted = guidancePath(requested);
      const hit = readable.find((item) => guidancePath(item.path) === wanted);
      return hit ? { absolutePath: hit.path, label: hit.path } : null;
    },
    notice(relativePath, action) {
      if (action !== "read" && action !== "write") {
        return "";
      }
      const hits = (guidance?.rules ?? []).filter((rule) => rule.apply === "path" && ruleMatchesPath(relativePath, rule.paths));
      return hits.map((rule) => `${rule.path}\n${rule.body}`).join("\n");
    },
  });
  const commands = nodeCommandTools(workspace, { sandbox: sandbox ?? "path-jail" });
  const registered = [...phase0Tools, proposeSkillTool, memoryTool, delegateTaskTool, ...catalog];
  const handlers = {
    ...files.handlers,
    ...commands.handlers,
    ...createPlanHandlers({ plan }),
    ...createSkillHandlers({ writeProposal: (name, text) => writeProposal(workspace, name, text) }),
    delegate_task: (call) => spawn(call),
    ...createMemoryHandlers({
      workspace,
      home,
      join: (...parts) => path.join(...parts),
      store: nodeMemoryStore(),
    }),
    ...mcpHandlers(catalog, callMcp),
    ...createBridgeHandlers({ tools: registered, authorized }),
  };
  const lookup = [proposeSkillTool, memoryTool, delegateTaskTool, ...catalog, ...bridgeTools];
  const look = nodePathLook();
  const resolve = (requested) => containPath(workspace, requested, look);
  const keys = new Set(priorKeys);
  const grants = sessionGrants.map((grant) => ({ ...grant }));
  const abortAfter = typeof env.RUHUI_ABORT_AFTER === "string" ? env.RUHUI_ABORT_AFTER : "";
  const hashOf = (call) => approvalHash(call.name, call.arguments);
  const subjectOf = (call) => resolveDeferredCall(call, registered, authorized);
  const adjusted = new Map();
  const prepare = async (call) => {
    if (adjusted.has(call.callId)) {
      return { ok: true, call: adjusted.get(call.callId) };
    }
    const resolved = subjectOf(call);
    if (!resolved.ok) {
      return { ok: false, result: bridgeError(resolved.hint) };
    }
    const gated = hookContext
      ? await runPreToolUse({ ...hookContext, call: resolved.call })
      : { ok: true, call: resolved.call };
    if (!gated.ok) {
      return { ok: false, result: deniedHook(gated.hint) };
    }
    adjusted.set(call.callId, gated.call);
    return { ok: true, call: gated.call };
  };
  return {
    async classify(call) {
      const prepared = await prepare(call);
      if (!prepared.ok) {
        return { kind: "deny", result: prepared.result };
      }
      const subject = prepared.call;
      const hash = hashOf(subject);
      return executeToolBatch({
        calls: [subject],
        mode,
        handlers,
        resolve,
        hash,
        grants,
        catalog: lookup,
        authorized,
        stopBeforeHandler: true,
      }).then(([outcome]) => {
        if (outcome.policy.decision === "ask") {
          return { kind: "ask", approval: approvalRequest(subject, hash, lookup) };
        }
        if (outcome.policy.decision === "deny") {
          return { kind: "deny", result: outcome.result };
        }
        return { kind: "allow" };
      });
    },
    async execute(call, signal, grant) {
      const prepared = await prepare(call);
      if (!prepared.ok) {
        return prepared.result;
      }
      const subject = prepared.call;
      const target = writeTarget(subject.arguments);
      if (target !== "" && keys.has(`${subject.name}\n${target}`)) {
        return skippedWriteResult(subject.name, target);
      }
      rememberGrant(grants, grant);
      const [outcome] = await executeToolBatch({
        calls: [subject],
        mode,
        handlers,
        resolve,
        hash: hashOf(subject),
        grants: grantsFor(grants, subject, grant),
        catalog: lookup,
        authorized,
      });
      if (abortAfter !== "" && (call.name === abortAfter || subject.name === abortAfter) && outcome.result.status === "ok") {
        signal.aborted = true;
      }
      if (hookContext && outcome.executed) {
        await runHookEvent({
          ...hookContext,
          event: "PostToolUse",
          payload: { tool: subject.name, arguments: subject.arguments, status: outcome.result.status },
        });
      }
      return outcome.result;
    },
  };
}

export function commitSkillProposal(input) {
  const decision = interpretSkillAnswer(input?.answer);
  if (!input || typeof input.workspace !== "string" || !isSkillName(input.name ?? "")) {
    return { written: false, decision };
  }
  if (decision !== "accept") {
    return { written: false, decision };
  }
  const proposal = containedSkillPath(input.workspace, ".ruhui", "proposals", input.name, "SKILL.md");
  const destination = containedSkillPath(input.workspace, ".ruhui", "skills", input.name, "SKILL.md");
  if (!proposal || !destination || !fs.existsSync(proposal)) {
    return { written: false, decision };
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, fs.readFileSync(proposal, "utf8"), "utf8");
  return { written: true, decision };
}

function writeProposal(workspace, name, text) {
  const destination = containedSkillPath(workspace, ".ruhui", "proposals", name, "SKILL.md");
  if (!destination) {
    throw new Error("提议路径越出工作区。");
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, text, "utf8");
}

function nodeMemoryStore() {
  return {
    read(absolutePath) {
      try {
        return fs.readFileSync(absolutePath, "utf8");
      } catch {
        return null;
      }
    },
    append(absolutePath, text) {
      fs.appendFileSync(absolutePath, text, "utf8");
    },
    ensureParent(absolutePath) {
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    },
  };
}

function containedSkillPath(workspace, ...parts) {
  const resolved = containPath(workspace, parts.join("/"), nodePathLook());
  return resolved.allowed ? resolved.absolutePath : null;
}

function allowHookPath(workspace, home, requested) {
  const look = nodePathLook();
  const insideWorkspace = containPath(workspace, requested, look);
  if (insideWorkspace.allowed) {
    return insideWorkspace;
  }
  const insideUserHooks = containPath(path.join(home, "hooks"), requested, look);
  return insideUserHooks.allowed ? insideUserHooks : insideWorkspace;
}

function loadHooks(home, workspace, source) {
  const user = readHookFile(source, path.join(home, "hooks.json"), "user");
  if (!user.ok) {
    return user;
  }
  const project = readHookFile(source, path.join(workspace, ".ruhui", "hooks.json"), "project");
  if (!project.ok) {
    return project;
  }
  return { ok: true, hooks: [...user.hooks, ...project.hooks] };
}

function readHookFile(source, file, origin) {
  const text = source.read(file);
  if (text === null || text.trim() === "") {
    return { ok: true, hooks: [] };
  }
  const parsed = parseHooksConfig(text, origin);
  if (!parsed.ok) {
    return { ok: false, text: parsed.text };
  }
  return { ok: true, hooks: parsed.hooks };
}

function deniedHook(hint) {
  return { status: "denied", content: [{ type: "text", text: hint }], artifacts: [], sideEffects: [], correctiveHint: hint };
}

function bridgeError(hint) {
  return { status: "error", content: [{ type: "text", text: hint }], artifacts: [], sideEffects: [], correctiveHint: hint };
}

function mcpHandlers(catalog, callMcp) {
  const handlers = {};
  if (!callMcp) {
    return handlers;
  }
  for (const tool of catalog ?? []) {
    if (tool.origin?.kind === "mcp") {
      handlers[tool.name] = (call) => callMcp(tool, call.arguments);
    }
  }
  return handlers;
}

function withWarnings(result, warnings) {
  if (!warnings || warnings.length === 0) {
    return result;
  }
  const extra = `${warnings.join("\n")}\n`;
  return { ...result, stderr: `${result.stderr ?? ""}${extra}` };
}

function openSession(files, sessionId, io) {
  const opened = openRollout({
    files,
    sessionId,
    pid: io.pid,
    isAlive: nodeProcessAlive,
    now: timestamp(),
    secrets: ["RUHUI_API_KEY", "RUHUI_OTHER_KEY"]
      .map((name) => io.env[name])
      .filter((value) => typeof value === "string" && value.length > 0),
  });
  if (!opened.ok) {
    return fail(1, opened.error === "locked" ? "会话正在使用。" : opened.error === "seq-gap" ? "轨迹断号，拒绝恢复。" : "轨迹无法恢复。");
  }
  return { ok: true, handle: opened.value };
}

function shownTools(events, turnId) {
  const args = new Map();
  for (const event of events) {
    if (event.turnId === turnId && event.type === "tool.started") {
      args.set(event.payload.callId, event.payload.arguments);
    }
  }
  const tools = [];
  for (const event of events) {
    if (event.turnId !== turnId || event.type !== "tool.finished") {
      continue;
    }
    if (!args.has(event.payload.callId) && event.payload.result.status === "denied") {
      continue;
    }
    tools.push({
      name: event.payload.name,
      arguments: args.get(event.payload.callId) ?? {},
      status: event.payload.result.status,
      text: visibleText(event.payload.result),
    });
  }
  return tools;
}

function visibleText(result) {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const block = blocks.find((item) => item && typeof item.text === "string" && item.text !== "");
  if (block) {
    return block.text;
  }
  return typeof result.correctiveHint === "string" ? result.correctiveHint : "";
}

function createProvider(env, configs) {
  if (env.RUHUI_PROVIDER === "scripted") {
    if (typeof env.RUHUI_SCRIPT !== "string" || env.RUHUI_SCRIPT === "") {
      return { ok: false, exitCode: 1, text: "未提供假模型脚本。" };
    }
    let script;
    try {
      script = JSON.parse(fs.readFileSync(env.RUHUI_SCRIPT, "utf8"));
    } catch {
      return { ok: false, exitCode: 1, text: "假模型脚本无法读取。" };
    }
    if (!Array.isArray(script)) {
      return { ok: false, exitCode: 1, text: "假模型脚本必须是数组。" };
    }
    return { ok: true, provider: createScriptedProvider(script) };
  }
  const model = configs.project.model ?? configs.user.model;
  if (!model || typeof model.baseUrl !== "string" || typeof model.model !== "string") {
    return { ok: false, exitCode: 1, text: "未配置模型。" };
  }
  return {
    ok: true,
    provider: nodeOpenAIProvider({
      baseUrl: model.baseUrl,
      model: model.model,
      apiKeyEnv: model.apiKeyEnv,
      env,
    }),
  };
}

function loadConfigs(home, workspace) {
  const user = readConfig(path.join(home, "config.json"), "用户配置");
  if (!user.ok) {
    return user;
  }
  const project = readConfig(path.join(workspace, ".ruhui", "config.json"), "项目配置");
  if (!project.ok) {
    return project;
  }
  return { ok: true, user: user.value, project: project.value };
}

function readConfig(file, label) {
  if (!fs.existsSync(file)) {
    return { ok: true, value: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { ok: false, text: `${label}不是合法 JSON。` };
  }
  const errors = validateConfig(schema, parsed);
  if (errors.length > 0) {
    return { ok: false, text: `${label}${errors[0]}` };
  }
  return { ok: true, value: parsed };
}

function budgetFor(command, configs) {
  const budget = {};
  const configured = { ...(configs.user.budget ?? {}), ...(configs.project.budget ?? {}) };
  for (const key of budgetKeys) {
    if (configured[key] !== undefined) {
      budget[key] = configured[key];
    }
  }
  if (command.maxToolCalls !== undefined) {
    budget.maxToolCalls = command.maxToolCalls;
  }
  return budget;
}

function workspaceRoot(cwd, home, source) {
  const found = discoverInstructions({ homeFile: path.join(home, "RUHUI.md"), cwd, source });
  return path.resolve(found.root);
}

function homeDirectory(env) {
  if (typeof env.RUHUI_HOME === "string" && env.RUHUI_HOME.trim() !== "") {
    return path.resolve(env.RUHUI_HOME);
  }
  return path.join(os.homedir(), ".ruhui");
}

function rejectHomeInside(workspace, home) {
  const relative = path.relative(workspace, home);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    return fail(1, "RUHUI_HOME 不能放在工作区里面。");
  }
  return { ok: true };
}

function newId(prefix) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let body = Date.now().toString(36);
  for (let count = 0; count < 6; count += 1) {
    body += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `${prefix}${body}`;
}

function timestamp() {
  return new Date().toISOString();
}

function output(exitCode, text) {
  return { exitCode, stdout: `${text}\n`, stderr: "" };
}

function fail(exitCode, text) {
  return { exitCode, stdout: "", stderr: text.endsWith("\n") ? text : `${text}\n` };
}
