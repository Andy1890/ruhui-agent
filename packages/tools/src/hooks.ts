import { commandDangerHint, directCommand, type CommandOutput, type CommandRunner } from "./command.js";

export const hookEvents = ["SessionStart", "PreToolUse", "PostToolUse", "PreCompact", "TurnEnd"] as const;
export const defaultHookTimeoutMs = 10000;

export type HookEvent = (typeof hookEvents)[number];
export type HookTimeoutAction = "deny" | "allow";

export type HookSpec = {
  event: HookEvent;
  command: string[];
  timeoutMs: number;
  onTimeout: HookTimeoutAction;
  source: "user" | "project";
};

export type HookCall = {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
};

const blockedEvents = new Set(["SubagentStart", "SubagentStop"]);

export function parseHooksConfig(text: string, source: "user" | "project"): { ok: true; hooks: HookSpec[] } | { ok: false; text: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, text: "hooks.json 不是 JSON。" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, text: "hooks.json 必须是对象。" };
  }
  const root = parsed as Record<string, unknown>;
  if (unknownKeys(root, ["hooks"])) {
    return { ok: false, text: "hooks.json 含有不认识的字段。" };
  }
  if (!Array.isArray(root.hooks)) {
    return { ok: false, text: "hooks.json 的 hooks 必须是数组。" };
  }
  const hooks: HookSpec[] = [];
  for (const item of root.hooks) {
    const read = readHook(item, source);
    if (!read.ok) {
      return read;
    }
    hooks.push(read.hook);
  }
  return { ok: true, hooks };
}

export function hookCommandProblem(
  command: readonly string[],
  resolve: (requested: string) => { allowed: boolean },
): string | null {
  if (command.length === 0 || command.some((item) => item.trim() === "")) {
    return "Hook 命令是空的。调用未执行。";
  }
  const danger = commandDangerHint({ args: [...command] }, resolve);
  if (danger) {
    return danger;
  }
  for (const token of command) {
    if (!looksLikePath(token)) {
      continue;
    }
    if (!resolve(token).allowed) {
      return `拒绝执行 Hook：路径越出工作区 ${token}。调用未执行。`;
    }
  }
  return null;
}

export async function runPreToolUse(input: {
  hooks: readonly HookSpec[];
  call: HookCall;
  sessionId: string;
  cwd: string;
  runner: CommandRunner;
  resolve: (requested: string) => { allowed: boolean };
}): Promise<{ ok: true; call: HookCall } | { ok: false; hint: string }> {
  let call = input.call;
  for (const hook of input.hooks) {
    if (hook.event !== "PreToolUse") {
      continue;
    }
    const outcome = await runOne(hook, "PreToolUse", input, { tool: call.name, arguments: call.arguments });
    if (outcome.kind === "deny" || outcome.kind === "failure") {
      return { ok: false, hint: outcome.hint };
    }
    if (outcome.kind === "rewrite") {
      call = { ...call, arguments: outcome.arguments };
    }
  }
  return { ok: true, call };
}

export async function runHookEvent(input: {
  hooks: readonly HookSpec[];
  event: HookEvent;
  sessionId: string;
  cwd: string;
  runner: CommandRunner;
  resolve: (requested: string) => { allowed: boolean };
  payload?: Record<string, unknown>;
}): Promise<void> {
  if (input.event === "PreToolUse") {
    return;
  }
  for (const hook of input.hooks) {
    if (hook.event !== input.event) {
      continue;
    }
    try {
      await runOne(hook, input.event, input, input.payload ?? {});
    } catch {
      // 非安全钩子失败时不改模式，也不放行尚未允许的工具。
    }
  }
}

async function runOne(
  hook: HookSpec,
  event: HookEvent,
  input: { sessionId: string; cwd: string; runner: CommandRunner; resolve: (requested: string) => { allowed: boolean } },
  fields: Record<string, unknown>,
): Promise<{ kind: "allow" } | { kind: "deny" | "failure"; hint: string } | { kind: "rewrite"; arguments: Record<string, unknown> }> {
  const problem = hookCommandProblem(hook.command, input.resolve);
  if (problem) {
    return event === "PreToolUse" ? { kind: "deny", hint: problem } : { kind: "failure", hint: problem };
  }
  const stdin = JSON.stringify({ event, sessionId: input.sessionId, network: false, ...fields });
  let output: CommandOutput;
  try {
    output = await input.runner.run(directCommand(hook.command, input.cwd, hook.timeoutMs, stdin));
  } catch {
    output = { kind: "failed" };
  }
  return interpretHookOutput(event, hook.onTimeout, output, typeof fields.tool === "string" ? fields.tool : "");
}

export function interpretHookOutput(
  event: HookEvent,
  onTimeout: HookTimeoutAction,
  output: CommandOutput,
  toolName: string,
): { kind: "allow" } | { kind: "deny" | "failure"; hint: string } | { kind: "rewrite"; arguments: Record<string, unknown> } {
  if (output.kind === "timeout") {
    if (onTimeout === "deny") {
      return { kind: "deny", hint: "Hook 超时，按 deny 处理。调用未执行。" };
    }
    return { kind: "allow" };
  }
  if (output.kind === "failed") {
    return { kind: "deny", hint: "Hook 未能启动。调用未执行。" };
  }
  if (output.code !== 0) {
    return { kind: "deny", hint: "Hook 失败。调用未执行。" };
  }
  if (event !== "PreToolUse" && output.stdout.trim() === "") {
    return { kind: "allow" };
  }
  return parseDecision(output.stdout, toolName);
}

function parseDecision(
  stdout: string,
  toolName: string,
): { kind: "allow" } | { kind: "deny" | "failure"; hint: string } | { kind: "rewrite"; arguments: Record<string, unknown> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { kind: "deny", hint: "Hook 没有返回决策。调用未执行。" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "deny", hint: "Hook 没有返回决策。调用未执行。" };
  }
  const decision = (parsed as Record<string, unknown>).decision;
  if (decision === "allow") {
    return { kind: "allow" };
  }
  if (decision === "deny") {
    const reason = (parsed as Record<string, unknown>).reason;
    const detail = typeof reason === "string" && reason.trim() !== "" ? reason.trim() : "Hook 拒绝了这次调用。";
    return { kind: "deny", hint: `${detail}调用未执行。` };
  }
  if (decision === "rewrite") {
    const record = parsed as Record<string, unknown>;
    if (typeof record.name === "string" && record.name !== toolName) {
      return { kind: "deny", hint: "Hook 不能修改工具名。调用未执行。" };
    }
    if (typeof record.tool === "string" && record.tool !== toolName) {
      return { kind: "deny", hint: "Hook 不能修改工具名。调用未执行。" };
    }
    if (!plainRecord(record.arguments)) {
      return { kind: "deny", hint: "Hook 改写的参数不是对象。调用未执行。" };
    }
    return { kind: "rewrite", arguments: record.arguments };
  }
  return { kind: "deny", hint: "Hook 没有返回决策。调用未执行。" };
}

function readHook(item: unknown, source: "user" | "project"): { ok: true; hook: HookSpec } | { ok: false; text: string } {
  if (item === null || typeof item !== "object" || Array.isArray(item)) {
    return { ok: false, text: "Hook 必须是对象。" };
  }
  const record = item as Record<string, unknown>;
  if (unknownKeys(record, ["event", "command", "timeoutMs", "onTimeout", "type"])) {
    return { ok: false, text: "Hook 含有不认识的字段。" };
  }
  if (record.type !== undefined && record.type !== "command") {
    return { ok: false, text: "Hook 只接受 command。" };
  }
  if (typeof record.event !== "string") {
    return { ok: false, text: "Hook 缺少事件。" };
  }
  if (blockedEvents.has(record.event)) {
    return { ok: false, text: `本阶段不触发 ${record.event}。` };
  }
  if (!isHookEvent(record.event)) {
    return { ok: false, text: `不认识的 Hook 事件 ${record.event}。` };
  }
  if (!Array.isArray(record.command) || record.command.some((part) => typeof part !== "string") || record.command.length === 0) {
    return { ok: false, text: "Hook 命令必须是非空字符串数组。" };
  }
  let timeoutMs = defaultHookTimeoutMs;
  if (record.timeoutMs !== undefined) {
    if (typeof record.timeoutMs !== "number" || !Number.isInteger(record.timeoutMs) || record.timeoutMs < 1) {
      return { ok: false, text: "Hook 超时必须是正整数毫秒。" };
    }
    timeoutMs = record.timeoutMs;
  }
  let onTimeout: HookTimeoutAction = record.event === "PreToolUse" ? "deny" : "allow";
  if (record.onTimeout !== undefined) {
    if (record.onTimeout !== "deny" && record.onTimeout !== "allow") {
      return { ok: false, text: "Hook 的 onTimeout 只能是 deny 或 allow。" };
    }
    onTimeout = record.onTimeout;
  }
  return { ok: true, hook: { event: record.event, command: record.command, timeoutMs, onTimeout, source } };
}

function isHookEvent(value: string): value is HookEvent {
  return (hookEvents as readonly string[]).includes(value);
}

function unknownKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).some((key) => !allowed.includes(key));
}

function looksLikePath(token: string): boolean {
  if (token.startsWith("-")) {
    return false;
  }
  const text = token.replaceAll("\\", "/");
  return text.includes("/") || text.includes("..") || text.startsWith("~") || /^[A-Za-z]:/.test(text);
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
