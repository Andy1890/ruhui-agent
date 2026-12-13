import type { ToolResult } from "pub.rh.agent.core";
import { closestAmong, type RegisteredTool } from "./registry.js";
import { schemaProblems, type JsonSchema } from "./schema.js";

export const bridgeSearchLimit = 8;
export const defaultBridgeLimits = { maxCount: 40, maxSchemaPercent: 10 };

const bridgeNames = ["tool_search", "tool_describe", "tool_call"] as const;
const bridgeNameSet = new Set<string>(bridgeNames);
const k1 = 1.2;
const b = 0.75;

const text = (description: string): JsonSchema => ({ type: "string", description });

const toolCallSchema: JsonSchema = {
  type: "object",
  properties: {
    name: text("要执行的工具名"),
    arguments: { type: "object", additionalProperties: true, description: "该工具自己的参数" },
  },
  required: ["name"],
  additionalProperties: false,
};

export const bridgeTools: readonly RegisteredTool[] = [
  {
    name: "tool_search",
    description: "在当前会话被允许的工具里检索名称、来源、描述和参数名。最多返回 8 个。不调用模型。",
    permissions: ["read"],
    concurrency: "parallel",
    aliases: [],
    inputSchema: {
      type: "object",
      properties: { query: text("检索词") },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "tool_describe",
    description: "返回指定工具的完整 schema。只能查看当前会话被允许的工具。",
    permissions: ["read"],
    concurrency: "parallel",
    aliases: [],
    inputSchema: {
      type: "object",
      properties: { name: text("工具名") },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "tool_call",
    description: "以真实工具的名义执行，并走该工具自己的权限和并发。",
    permissions: ["read"],
    concurrency: "parallel",
    aliases: [],
    inputSchema: toolCallSchema,
  },
];

export type BridgeLimits = { maxCount: number; maxSchemaPercent: number };

export function mergeBridgeLimits(user: unknown, project: unknown): BridgeLimits {
  const userLimits = readLimits(user);
  const projectLimits = readLimits(project);
  let maxCount = userLimits.maxCount ?? defaultBridgeLimits.maxCount;
  let maxSchemaPercent = userLimits.maxSchemaPercent ?? defaultBridgeLimits.maxSchemaPercent;
  if (projectLimits.maxCount !== undefined && projectLimits.maxCount < maxCount) {
    maxCount = projectLimits.maxCount;
  }
  if (projectLimits.maxSchemaPercent !== undefined && projectLimits.maxSchemaPercent < maxSchemaPercent) {
    maxSchemaPercent = projectLimits.maxSchemaPercent;
  }
  return { maxCount, maxSchemaPercent };
}

export function schemaTokenEstimate(tool: RegisteredTool): number {
  return Math.ceil(utf8Bytes(JSON.stringify(tool.inputSchema)) / 4);
}

export function visibleTools(tools: readonly RegisteredTool[], authorized?: readonly string[]): RegisteredTool[] {
  const allowed = authorized ? new Set(authorized.map(exactKey)) : null;
  const seen = new Set<string>();
  const visible: RegisteredTool[] = [];
  for (const tool of tools) {
    if (bridgeNameSet.has(tool.name) || seen.has(tool.name)) {
      continue;
    }
    if (allowed && !allowed.has(tool.name)) {
      continue;
    }
    seen.add(tool.name);
    visible.push(tool);
  }
  return visible;
}

export function presentTools(tools: readonly RegisteredTool[], options: BridgeLimits & {
  contextWindow: number;
  authorized?: readonly string[];
}): { bridged: boolean; tools: { name: string; description: string; schema: string }[] } {
  const visible = visibleTools(tools, options.authorized);
  const tokens = visible.reduce((sum, tool) => sum + schemaTokenEstimate(tool), 0);
  const bridged = visible.length > options.maxCount || tokens * 100 > options.contextWindow * options.maxSchemaPercent;
  const shown = bridged ? bridgeTools : visible;
  return {
    bridged,
    tools: shown.map((tool) => ({
      name: tool.name,
      description: tool.description,
      schema: JSON.stringify(tool.inputSchema),
    })),
  };
}

export function searchDeferredTools(tools: readonly RegisteredTool[], query: string, authorized?: readonly string[]): RegisteredTool[] {
  const visible = visibleTools(tools, authorized);
  const exact = visible.filter((tool) => exactNames(tool).includes(exactKey(query))).sort(byName);
  const docs = visible.map((tool) => ({ tool, tokens: documentTokens(tool) }));
  const queryTokens = tokens(query);
  const average = docs.length === 0 ? 1 : docs.reduce((sum, doc) => sum + doc.tokens.length, 0) / docs.length || 1;
  const documentFrequency = new Map<string, number>();
  for (const doc of docs) {
    for (const token of new Set(doc.tokens)) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const ranked: { tool: RegisteredTool; score: number }[] = [];
  const exactNameset = new Set(exact.map((tool) => tool.name));
  for (const doc of docs) {
    if (exactNameset.has(doc.tool.name)) {
      continue;
    }
    const frequency = termFrequency(doc.tokens);
    let score = 0;
    for (const token of new Set(queryTokens)) {
      const freq = frequency.get(token) ?? 0;
      if (freq === 0) {
        continue;
      }
      const found = documentFrequency.get(token) ?? 0;
      const idf = Math.log((docs.length - found + 0.5) / (found + 0.5) + 1);
      const denominator = freq + k1 * (1 - b + b * (doc.tokens.length / average));
      score += idf * ((freq * (k1 + 1)) / denominator);
    }
    if (score > 0) {
      ranked.push({ tool: doc.tool, score });
    }
  }
  ranked.sort((left, right) => right.score - left.score || byName(left.tool, right.tool));
  return [...exact, ...ranked.map((item) => item.tool)].slice(0, bridgeSearchLimit);
}

export function describeDeferredTool(tools: readonly RegisteredTool[], name: string, authorized?: readonly string[]): string {
  const found = findVisible(name, tools, authorized);
  if (!found) {
    return unknownHint(name, tools, authorized);
  }
  return `${found.name}\n${found.description}\n${JSON.stringify(found.inputSchema)}`;
}

export function resolveDeferredCall(call: {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
}, tools: readonly RegisteredTool[], authorized?: readonly string[]): { ok: true; call: { callId: string; name: string; arguments: Record<string, unknown> } } | { ok: false; hint: string } {
  if (call.name !== "tool_call") {
    if (authorized && !bridgeNameSet.has(call.name) && !findVisible(call.name, tools, authorized)) {
      return { ok: false, hint: unknownHint(call.name, tools, authorized) };
    }
    return { ok: true, call };
  }
  const problems = schemaProblems(toolCallSchema, call.arguments);
  if (problems.length > 0) {
    return { ok: false, hint: `参数不符合 tool_call 的 schema：${problems.join("；")}。调用未执行。请补全参数后重试。` };
  }
  const requested = typeof call.arguments.name === "string" ? call.arguments.name : "";
  if (bridgeNameSet.has(exactKey(requested))) {
    return { ok: false, hint: `不能通过工具桥调用 ${exactKey(requested)}。调用未执行。` };
  }
  const nested = call.arguments.arguments === undefined ? {} : call.arguments.arguments;
  if (nested === null || typeof nested !== "object" || Array.isArray(nested)) {
    return { ok: false, hint: "tool_call 的 arguments 必须是对象。调用未执行。" };
  }
  const found = findVisible(requested, tools, authorized);
  if (!found) {
    return { ok: false, hint: unknownHint(requested, tools, authorized) };
  }
  return { ok: true, call: { callId: call.callId, name: found.name, arguments: nested as Record<string, unknown> } };
}

export function createBridgeHandlers(input: {
  tools: readonly RegisteredTool[];
  authorized?: readonly string[];
}): Record<string, (call: { callId: string; name: string; arguments: Record<string, unknown> }) => ToolResult> {
  return {
    tool_search(call) {
      const query = call.arguments.query;
      if (typeof query !== "string" || query.trim() === "") {
        return errorResult("请给出检索词。调用未执行。");
      }
      const found = searchDeferredTools(input.tools, query, input.authorized);
      if (found.length === 0) {
        return okResult("没有匹配的工具。");
      }
      return okResult(found.map((tool) => `${tool.name}\n  ${tool.description}`).join("\n"));
    },
    tool_describe(call) {
      const name = call.arguments.name;
      if (typeof name !== "string" || name.trim() === "") {
        return errorResult("请给出工具名。调用未执行。");
      }
      const text = describeDeferredTool(input.tools, name, input.authorized);
      if (text.startsWith("未知工具")) {
        return errorResult(text);
      }
      return okResult(text);
    },
  };
}

function readLimits(config: unknown): { maxCount?: number; maxSchemaPercent?: number } {
  if (config === null || typeof config !== "object") {
    return {};
  }
  const tools = (config as { tools?: unknown }).tools;
  if (tools === null || typeof tools !== "object") {
    return {};
  }
  const bridge = (tools as { bridge?: unknown }).bridge;
  if (bridge === null || typeof bridge !== "object") {
    return {};
  }
  const source = bridge as { maxCount?: unknown; maxSchemaPercent?: unknown };
  return { maxCount: positiveInt(source.maxCount), maxSchemaPercent: positiveInt(source.maxSchemaPercent) };
}

function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code <= 0xffff) {
      bytes += 3;
    } else {
      bytes += 4;
    }
  }
  return bytes;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function findVisible(name: string, tools: readonly RegisteredTool[], authorized?: readonly string[]): RegisteredTool | null {
  const key = exactKey(name);
  for (const tool of visibleTools(tools, authorized)) {
    if (tool.name === key || tool.aliases.includes(key)) {
      return tool;
    }
  }
  return null;
}

function unknownHint(name: string, tools: readonly RegisteredTool[], authorized?: readonly string[]): string {
  const closest = closestAmong(name, visibleTools(tools, authorized));
  if (closest === "") {
    return `未知工具 ${name}。调用未执行。`;
  }
  return `未知工具 ${name}。最接近的已注册名称是 ${closest}。调用未执行。`;
}

function exactNames(tool: RegisteredTool): string[] {
  const names = [tool.name, ...tool.aliases];
  if (tool.origin) {
    names.push(tool.origin.name);
  }
  return names.map(exactKey);
}

function documentTokens(tool: RegisteredTool): string[] {
  const parts = [tool.name, ...tool.aliases, tool.description];
  if (tool.origin) {
    parts.push(tool.origin.source, tool.origin.name);
  }
  parts.push(...propertyNames(tool.inputSchema));
  return parts.flatMap((part) => tokens(part));
}

function propertyNames(schema: JsonSchema): string[] {
  if (schema.type !== "object" || !schema.properties) {
    return [];
  }
  const names: string[] = [];
  for (const [key, child] of Object.entries(schema.properties)) {
    names.push(key);
    names.push(...propertyNames(child));
  }
  return names;
}

function tokens(value: string): string[] {
  const lower = value.toLowerCase();
  const found: string[] = [];
  for (const word of lower.match(/[a-z0-9_]+/g) ?? []) {
    found.push(word);
    if (word.includes("_")) {
      for (const part of word.split("_")) {
        if (part !== "") {
          found.push(part);
        }
      }
    }
  }
  for (const char of lower) {
    if (char >= "\u3400" && char <= "\u9fff") {
      found.push(char);
    }
  }
  return found;
}

function termFrequency(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts;
}

function exactKey(value: string): string {
  return value.trim().toLowerCase().replaceAll("-", "_");
}

function byName(left: RegisteredTool, right: RegisteredTool): number {
  if (left.name < right.name) {
    return -1;
  }
  if (left.name > right.name) {
    return 1;
  }
  return 0;
}

function okResult(text: string): ToolResult {
  return { status: "ok", content: [{ type: "text", text }], artifacts: [], sideEffects: [] };
}

function errorResult(hint: string): ToolResult {
  return { status: "error", content: [{ type: "text", text: hint }], artifacts: [], sideEffects: [], correctiveHint: hint };
}
