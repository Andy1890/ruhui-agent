import { commandDangerHint } from "./command.js";
import type { RegisteredTool } from "./registry.js";

export type PolicyDecision = {
  decision: "allow" | "deny";
  step: 1 | 2 | 4;
  hint: string;
};

export type PolicyRule = {
  source: "cli" | "user" | "project";
  effect: "deny" | "allow";
  tool: string;
};

export type PolicyContext = {
  arguments?: Record<string, unknown>;
  rules?: readonly PolicyRule[];
  resolve?: (requested: string) => { allowed: boolean };
};

const planAllowed = new Set(["read_file", "list_dir", "search_files", "update_plan", "ask_user"]);
const phase1ModeText = "default 和 full 将在 Phase 1 提供。";

export function mergeMode(input: {
  cli?: string;
  user?: string;
  project?: string;
}): { ok: true; mode: "plan" | "workspace-write" } | { ok: false; text: string } {
  for (const value of [input.cli, input.user, input.project]) {
    if (value === undefined) {
      continue;
    }
    if (value === "default" || value === "full") {
      return { ok: false, text: phase1ModeText };
    }
    if (value !== "plan" && value !== "workspace-write") {
      return { ok: false, text: "模式必须是 plan 或 workspace-write。" };
    }
  }
  if (input.cli === "plan" || input.cli === "workspace-write") {
    return { ok: true, mode: input.cli };
  }
  let mode: "plan" | "workspace-write" = input.user === "workspace-write" ? "workspace-write" : "plan";
  if (input.project === "plan") {
    mode = "plan";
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
  if (mode !== "plan" && mode !== "workspace-write") {
    return deny(4, `模式 ${mode} 在 Phase 0 不可用。请改用 --mode workspace-write。`);
  }
  if (tool.permissions.includes("network")) {
    return deny(4, `拒绝执行 ${tool.name}：Phase 0 不提供网络。`);
  }
  if (mode === "plan" && !planAllowed.has(tool.name)) {
    const kind = tool.permissions.includes("write") ? "写入" : "命令";
    return deny(4, `拒绝执行 ${tool.name}：当前模式 plan 不允许${kind}。请改用 --mode workspace-write。`);
  }
  return { decision: "allow", step: 4, hint: "" };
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

function deny(step: 1 | 2 | 4, hint: string): PolicyDecision {
  return { decision: "deny", step, hint };
}
