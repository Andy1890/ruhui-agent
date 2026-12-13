import type { ToolResult } from "pub.rh.agent.core";
import { bridgeTools, resolveDeferredCall } from "./bridge.js";
import { decideToolPolicy, type PolicyGrant, type PolicyRule } from "./policy.js";
import { closestToolName, findRegisteredTool, phase0Tools, type RegisteredTool } from "./registry.js";
import { schemaProblems } from "./schema.js";

export type ToolHandler = (call: {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
}) => Promise<ToolResult> | ToolResult;

export type ToolCallInput = {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
};

export type ToolCallOutcome = {
  callId: string;
  name: string;
  policy: { decision: "allow" | "deny" | "ask"; step?: 1 | 2 | 3 | 4 | 5 };
  result: ToolResult;
  executed: boolean;
};

const toolStatuses = new Set(["ok", "error", "denied", "needs_approval", "cancelled", "timeout"]);

export async function executeToolBatch(input: {
  calls: readonly ToolCallInput[];
  mode: string;
  handlers: Partial<Record<string, ToolHandler>>;
  rules?: readonly PolicyRule[];
  resolve?: (requested: string) => { allowed: boolean };
  hash?: string;
  grants?: readonly PolicyGrant[];
  stopBeforeHandler?: boolean;
  catalog?: readonly RegisteredTool[];
  authorized?: readonly string[];
}): Promise<ToolCallOutcome[]> {
  const catalog = input.catalog ?? [];
  const registry = [...phase0Tools, ...catalog];
  const lookup = [...catalog, ...bridgeTools];
  const planned = input.calls.map((call) => {
    const resolved = resolveDeferredCall(call, registry, input.authorized);
    if (!resolved.ok) {
      return { call, tool: null as RegisteredTool | null, blocked: resolved.hint };
    }
    return { call: resolved.call, tool: findRegisteredTool(resolved.call.name, lookup), blocked: null as string | null };
  });
  const serial = planned.some((item) => item.tool?.concurrency === "serial");
  if (!serial) {
    return Promise.all(planned.map((item) => runCall(item, { ...input, catalog })));
  }
  const outcomes: ToolCallOutcome[] = [];
  for (const item of planned) {
    outcomes.push(await runCall(item, { ...input, catalog }));
  }
  return outcomes;
}

async function runCall(
  planned: { call: ToolCallInput; tool: RegisteredTool | null; blocked: string | null },
  input: {
    mode: string;
    handlers: Partial<Record<string, ToolHandler>>;
    rules?: readonly PolicyRule[];
    resolve?: (requested: string) => { allowed: boolean };
    hash?: string;
    grants?: readonly PolicyGrant[];
    stopBeforeHandler?: boolean;
    catalog?: readonly RegisteredTool[];
  },
): Promise<ToolCallOutcome> {
  const call = planned.call;
  const tool = planned.tool;
  if (planned.blocked) {
    return outcome(call.callId, call.name, allow, errorResult(planned.blocked), false);
  }
  if (!tool) {
    const hint = `未知工具 ${call.name}。最接近的已注册名称是 ${closestToolName(call.name, input.catalog ?? [])}。调用未执行。`;
    return outcome(call.callId, call.name, allow, errorResult(hint), false);
  }
  const problems = schemaProblems(tool.inputSchema, call.arguments);
  if (problems.length > 0) {
    const note = tool.permissions.includes("write") ? "文件未被写入。" : "调用未执行。";
    const hint = `参数不符合 ${tool.name} 的 schema：${problems.join("；")}。${note}请补全参数后重试。`;
    return outcome(call.callId, tool.name, allow, errorResult(hint), false);
  }
  const policy = decideToolPolicy(input.mode, tool, {
    arguments: call.arguments,
    rules: input.rules,
    resolve: input.resolve,
    hash: input.hash,
    grants: input.grants,
  });
  if (policy.decision === "deny") {
    return outcome(call.callId, tool.name, { decision: "deny", step: policy.step }, deniedResult(policy.hint), false);
  }
  if (policy.decision === "ask") {
    return outcome(call.callId, tool.name, { decision: "ask", step: policy.step }, holdResult(policy.hint), false);
  }
  if (input.stopBeforeHandler) {
    return outcome(call.callId, tool.name, { decision: "allow", step: policy.step }, holdResult(""), false);
  }
  const handler = input.handlers[tool.name];
  if (!handler) {
    return outcome(call.callId, tool.name, allow, errorResult(`工具 ${tool.name} 尚未接入处理函数。调用未执行。`), false);
  }
  try {
    const raw = await handler({
      callId: call.callId,
      name: tool.name,
      arguments: structuredClone(call.arguments),
    });
    const parsed = asToolResult(raw);
    if (!parsed) {
      return outcome(call.callId, tool.name, allow, errorResult("工具结果无法归一化。"), true);
    }
    return outcome(call.callId, tool.name, allow, parsed, true);
  } catch {
    return outcome(call.callId, tool.name, allow, errorResult("工具执行失败。"), true);
  }
}

const allow = { decision: "allow" } as const;

function outcome(
  callId: string,
  name: string,
  policy: { decision: "allow" | "deny" | "ask"; step?: 1 | 2 | 3 | 4 | 5 },
  result: ToolResult,
  executed: boolean,
): ToolCallOutcome {
  return { callId, name, policy: { decision: policy.decision, step: policy.step }, result, executed };
}

function errorResult(hint: string): ToolResult {
  return { status: "error", content: [{ type: "text", text: hint }], artifacts: [], sideEffects: [], correctiveHint: hint };
}

function holdResult(hint: string): ToolResult {
  return { status: "needs_approval", content: [{ type: "text", text: hint }], artifacts: [], sideEffects: [], correctiveHint: hint === "" ? "等待审批。" : hint };
}

function deniedResult(hint: string): ToolResult {
  return { status: "denied", content: [{ type: "text", text: hint }], artifacts: [], sideEffects: [], correctiveHint: hint };
}

function asToolResult(value: unknown): ToolResult | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const source = value as Record<string, unknown>;
  if (typeof source.status !== "string" || !toolStatuses.has(source.status)) {
    return null;
  }
  if (!Array.isArray(source.content) || !Array.isArray(source.artifacts) || !Array.isArray(source.sideEffects)) {
    return null;
  }
  if (source.status !== "ok" && source.sideEffects.length > 0) {
    return null;
  }
  if (source.status !== "ok" && (typeof source.correctiveHint !== "string" || source.correctiveHint.trim() === "")) {
    return null;
  }
  for (const block of source.content) {
    if (block === null || typeof block !== "object" || Array.isArray(block)) {
      return null;
    }
    const text = block as Record<string, unknown>;
    if (text.type !== "text" || typeof text.text !== "string") {
      return null;
    }
  }
  return source as ToolResult;
}
