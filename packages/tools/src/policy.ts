import { commandDangerHint } from "./command.js";
import type { RegisteredTool } from "./registry.js";

export type PolicyDecision = {
  decision: "allow" | "deny" | "ask";
  step: 1 | 2 | 3 | 4 | 5;
  hint: string;
};

export type PolicyRule = {
  source: "cli" | "user" | "project";
  effect: "deny" | "allow";
  tool: string;
};

export type PolicyGrant = {
  tool: string;
  hash: string;
  decision: "allow_once" | "allow_session";
};

export type PolicyContext = {
  arguments?: Record<string, unknown>;
  rules?: readonly PolicyRule[];
  resolve?: (requested: string) => { allowed: boolean };
  hash?: string;
  grants?: readonly PolicyGrant[];
};

export const sessionModes = ["plan", "default", "workspace-write", "full"] as const;
export type SessionMode = (typeof sessionModes)[number];

const modeRank: Record<SessionMode, number> = {
  plan: 0,
  default: 1,
  "workspace-write": 2,
  full: 3,
};

const planAllowed = new Set([
  "read_file",
  "list_dir",
  "search_files",
  "update_plan",
  "ask_user",
  "tool_search",
  "tool_describe",
  "tool_call",
  "propose_skill",
]);
const modeText = "模式必须是 plan、default、workspace-write 或 full。";

export function mergeMode(input: {
  cli?: string;
  user?: string;
  project?: string;
}): { ok: true; mode: SessionMode } | { ok: false; text: string } {
  const cli = readMode(input.cli);
  if (!cli.ok) {
    return cli;
  }
  const user = readMode(input.user);
  if (!user.ok) {
    return user;
  }
  const project = readMode(input.project);
  if (!project.ok) {
    return project;
  }
  if (cli.mode) {
    return { ok: true, mode: cli.mode };
  }
  let mode: SessionMode = user.mode ?? "plan";
  if (project.mode && modeRank[project.mode] < modeRank[mode]) {
    mode = project.mode;
  }
  return { ok: true, mode };
}

export function decideToolPolicy(mode: string, tool: RegisteredTool, context: PolicyContext = {}): PolicyDecision {
  const denied = explicitDeny(tool.name, context.rules ?? []);
  if (denied) {
    return deny(1, denied);
  }
  if (tool.name === "execute_command") {
    const danger = commandDangerHint(context.arguments ?? {}, context.resolve);
    if (danger) {
      return deny(2, danger);
    }
  }
  if (context.hash && (context.grants ?? []).some((grant) => grant.tool === tool.name && grant.hash === context.hash)) {
    return permit(3);
  }
  if (!isSessionMode(mode)) {
    return deny(4, modeText);
  }
  if (tool.name === "memory") {
    return decideMemoryPolicy(mode, context.arguments ?? {});
  }
  const writes = tool.permissions.includes("write");
  const executes = tool.permissions.includes("execute");
  const network = tool.permissions.includes("network");
  if (mode === "plan") {
    if (planAllowed.has(tool.name)) {
      return permit(4);
    }
    if (network) {
      return deny(4, `拒绝执行 ${tool.name}：当前模式 plan 不提供网络。`);
    }
    const kind = writes ? "写入" : "命令";
    return deny(4, `拒绝执行 ${tool.name}：当前模式 plan 不允许${kind}。请改用 --mode workspace-write。`);
  }
  if (network) {
    return ask(`当前模式 ${mode} 需要审批后才能使用网络。调用未执行。`);
  }
  if (mode === "default" && (writes || executes)) {
    const kind = writes ? "写入" : "执行命令";
    return ask(`当前模式 default 需要审批后才能${kind}。调用未执行。`);
  }
  return permit(4);
}

function decideMemoryPolicy(mode: SessionMode, args: Record<string, unknown>): PolicyDecision {
  const action = typeof args.action === "string" ? args.action : "";
  if (action === "read") {
    return permit(4);
  }
  if (action !== "append") {
    return deny(4, "memory 的 action 必须是 read 或 append。调用未执行。");
  }
  if (mode === "plan") {
    return deny(4, "拒绝执行 memory：当前模式 plan 不允许写入。请改用 --mode workspace-write。");
  }
  if (mode === "default") {
    return ask("当前模式 default 需要审批后才能写入。调用未执行。");
  }
  return permit(4);
}

function readMode(value: string | undefined): { ok: true; mode?: SessionMode } | { ok: false; text: string } {
  if (value === undefined) {
    return { ok: true };
  }
  if (isSessionMode(value)) {
    return { ok: true, mode: value };
  }
  return { ok: false, text: modeText };
}

function isSessionMode(value: string): value is SessionMode {
  return (sessionModes as readonly string[]).includes(value);
}

function explicitDeny(tool: string, rules: readonly PolicyRule[]): string | null {
  const sources = ["cli", "user", "project"] as const;
  for (const source of sources) {
    if (rules.some((rule) => rule.source === source && rule.effect === "deny" && rule.tool === tool)) {
      const who = source === "cli" ? "命令行" : source === "user" ? "用户配置" : "项目配置";
      return `拒绝执行 ${tool}：${who}拒绝了该工具。调用未执行。`;
    }
  }
  return null;
}

function permit(step: 3 | 4): PolicyDecision {
  return { decision: "allow", step, hint: "" };
}

function ask(hint: string): PolicyDecision {
  return { decision: "ask", step: 5, hint };
}

function deny(step: 1 | 2 | 4, hint: string): PolicyDecision {
  return { decision: "deny", step, hint };
}
