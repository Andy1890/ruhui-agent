import type { RegisteredTool } from "./registry.js";

export const maxDelegateDepth = 3;

export const delegateTaskTool: RegisteredTool = {
  name: "delegate_task",
  description: "把子任务交给同构子会话。深度最多 3，工具必须是父工具集的子集，预算从父预算扣减。",
  permissions: ["execute"],
  concurrency: "serial",
  aliases: [],
  inputSchema: {
    type: "object",
    properties: {
      task: { type: "string", description: "子任务" },
      tools: {
        type: "array",
        items: { type: "string" },
        description: "子会话工具白名单，必须是父工具集的子集",
      },
      budget: {
        type: "object",
        properties: {
          maxToolCalls: { type: "integer", minimum: 1, description: "子会话工具调用上限" },
        },
        additionalProperties: false,
        description: "从父预算中分出的上限",
      },
    },
    required: ["task"],
    additionalProperties: false,
  },
};

export function planDelegation(input: {
  depth: number;
  parentTools: readonly string[];
  requestedTools?: readonly string[];
  maxToolCalls?: number;
  spentToolCalls?: number;
  requestedToolCalls?: number;
}): { ok: true; depth: number; tools: string[]; maxToolCalls?: number } | { ok: false; hint: string } {
  const nextDepth = input.depth + 1;
  if (nextDepth > maxDelegateDepth) {
    return { ok: false, hint: `委派深度不能超过 ${maxDelegateDepth}。` };
  }
  const parent = new Set(input.parentTools);
  const requested = input.requestedTools;
  if (requested) {
    const outside = requested.filter((name) => !parent.has(name));
    if (outside.length > 0) {
      return { ok: false, hint: `子工具必须是父工具集的子集：${outside.join("、")}。` };
    }
  }
  const tools = requested ? [...requested] : [...input.parentTools];
  const spent = input.spentToolCalls ?? 0;
  let maxToolCalls = input.maxToolCalls;
  if (input.requestedToolCalls !== undefined) {
    if (!Number.isInteger(input.requestedToolCalls) || input.requestedToolCalls < 1) {
      return { ok: false, hint: "子预算 maxToolCalls 必须是正整数。" };
    }
    if (input.maxToolCalls !== undefined && spent + input.requestedToolCalls > input.maxToolCalls) {
      return { ok: false, hint: "子预算超过父预算剩余的工具调用次数。" };
    }
    maxToolCalls = input.maxToolCalls === undefined
      ? input.requestedToolCalls
      : Math.min(input.maxToolCalls, input.requestedToolCalls);
  }
  return { ok: true, depth: nextDepth, tools, maxToolCalls };
}
