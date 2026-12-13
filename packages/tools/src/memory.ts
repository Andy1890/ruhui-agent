import type { ToolResult } from "pub.rh.agent.core";
import type { RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./runtime.js";

export const memoryLineLimit = 200;
const topicNamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const scopes = ["project", "user"] as const;
const actions = ["read", "append"] as const;

export type MemoryScope = (typeof scopes)[number];

export type MemoryStore = {
  read(absolutePath: string): string | null;
  append(absolutePath: string, text: string): void;
  ensureParent(absolutePath: string): void;
};

export const memoryTool: RegisteredTool = {
  name: "memory",
  description: "读取或追加长期记忆。项目索引是 .ruhui/memory/MEMORY.md，用户主题只放在用户目录。",
  permissions: ["read", "write"],
  concurrency: "serial",
  aliases: [],
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: actions, description: "read 或 append" },
      scope: { type: "string", enum: scopes, description: "默认 project" },
      topic: { type: "string", description: "主题名，对应 project/<topic>.md 或 user/<topic>.md" },
      text: { type: "string", description: "追加正文，仅 append" },
      indexEntry: { type: "string", description: "写入索引的条目，append 时必填且须含主题路径" },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

export function createMemoryHandlers(input: {
  workspace: string;
  home: string;
  store: MemoryStore;
  join: (...parts: string[]) => string;
}): Partial<Record<string, ToolHandler>> {
  return {
    memory: (call) => runMemory(input, call.arguments),
  };
}

function runMemory(
  input: { workspace: string; home: string; store: MemoryStore; join: (...parts: string[]) => string },
  args: Record<string, unknown>,
): ToolResult {
  const action = typeof args.action === "string" ? args.action : "";
  const scope = typeof args.scope === "string" && args.scope !== "" ? args.scope : "project";
  if (!isAction(action) || !isScope(scope)) {
    return failure("参数不符合 memory 的 schema。调用未执行。");
  }
  const projectIndex = input.join(input.workspace, ".ruhui", "memory", "MEMORY.md");
  const userIndex = input.join(input.home, "memory", "MEMORY.md");
  const indexPath = scope === "project" ? projectIndex : userIndex;
  const indexText = input.store.read(indexPath);
  const indexLines = lineCount(indexText ?? "");
  if (indexLines > memoryLineLimit) {
    return failure(`${displayIndex(scope, indexPath)} 有 ${indexLines} 行，超过 ${memoryLineLimit} 行上限。请先合并旧条目。调用未执行。`);
  }
  if (action === "read") {
    return readMemory(input, scope, args.topic, indexPath, indexText);
  }
  return appendMemory(input, scope, args, indexPath, indexText ?? "", indexLines);
}

function readMemory(
  input: { store: MemoryStore; join: (...parts: string[]) => string; workspace: string; home: string },
  scope: MemoryScope,
  topicValue: unknown,
  indexPath: string,
  indexText: string | null,
): ToolResult {
  if (topicValue === undefined || topicValue === null || topicValue === "") {
    if (indexText === null || indexText.trim() === "") {
      return ok(scope === "project" ? "还没有项目记忆索引。" : "还没有用户记忆索引。");
    }
    return ok(indexText);
  }
  if (typeof topicValue !== "string" || !topicNamePattern.test(topicValue)) {
    return failure("主题名不合法。调用未执行。");
  }
  const topicPath = topicAbsolute(input, scope, topicValue);
  const text = input.store.read(topicPath);
  if (text === null) {
    return failure(`主题不存在：${topicLabel(scope, topicValue)}。`);
  }
  return ok(text);
}

function appendMemory(
  input: { store: MemoryStore; join: (...parts: string[]) => string; workspace: string; home: string },
  scope: MemoryScope,
  args: Record<string, unknown>,
  indexPath: string,
  indexText: string,
  indexLines: number,
): ToolResult {
  const topic = typeof args.topic === "string" ? args.topic : "";
  const text = typeof args.text === "string" ? args.text : "";
  const indexEntry = typeof args.indexEntry === "string" ? args.indexEntry.trim() : "";
  if (!topicNamePattern.test(topic) || text === "" || indexEntry === "") {
    return failure("追加记忆需要 topic、text 和 indexEntry。记忆未被写入。");
  }
  const label = topicLabel(scope, topic);
  if (!indexEntry.includes(label)) {
    return failure(`索引条目必须包含主题路径 ${label}。记忆未被写入。`);
  }
  const nextIndex = indexText === "" || indexText.endsWith("\n") ? `${indexText}${indexEntry}\n` : `${indexText}\n${indexEntry}\n`;
  const nextLines = lineCount(nextIndex);
  if (nextLines > memoryLineLimit) {
    return failure(`追加后 ${displayIndex(scope, indexPath)} 会有 ${nextLines} 行，超过 ${memoryLineLimit} 行上限。请先合并旧条目。记忆未被写入。`);
  }
  const topicPath = topicAbsolute(input, scope, topic);
  const body = text.endsWith("\n") ? text : `${text}\n`;
  try {
    input.store.ensureParent(topicPath);
    input.store.ensureParent(indexPath);
    input.store.append(topicPath, body);
    input.store.append(indexPath, indexText === "" || indexText.endsWith("\n") ? `${indexEntry}\n` : `\n${indexEntry}\n`);
  } catch {
    return failure("记忆写入失败。记忆未被写入。");
  }
  return {
    status: "ok",
    content: [{ type: "text", text: `已追加到 ${label}，并更新 ${displayIndex(scope, indexPath)}。` }],
    artifacts: [
      { id: label, kind: "file", uri: label, mediaType: "text/plain" },
      { id: displayIndex(scope, indexPath), kind: "file", uri: displayIndex(scope, indexPath), mediaType: "text/plain" },
    ],
    sideEffects: [
      { kind: "write", target: label, summary: `已追加 ${label}` },
      { kind: "write", target: displayIndex(scope, indexPath), summary: `已更新 ${displayIndex(scope, indexPath)}` },
    ],
  };
}

function topicAbsolute(
  input: { join: (...parts: string[]) => string; workspace: string; home: string },
  scope: MemoryScope,
  topic: string,
): string {
  if (scope === "project") {
    return input.join(input.workspace, ".ruhui", "memory", "project", `${topic}.md`);
  }
  return input.join(input.home, "memory", "user", `${topic}.md`);
}

function topicLabel(scope: MemoryScope, topic: string): string {
  return scope === "project" ? `.ruhui/memory/project/${topic}.md` : `memory/user/${topic}.md`;
}

function displayIndex(scope: MemoryScope, absolutePath: string): string {
  return scope === "project" ? ".ruhui/memory/MEMORY.md" : absolutePath.replaceAll("\\", "/");
}

function lineCount(text: string): number {
  if (text === "") {
    return 0;
  }
  const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const parts = normalized.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") {
    return parts.length - 1;
  }
  return parts.length;
}

function isAction(value: string): value is (typeof actions)[number] {
  return (actions as readonly string[]).includes(value);
}

function isScope(value: string): value is MemoryScope {
  return (scopes as readonly string[]).includes(value);
}

function ok(text: string): ToolResult {
  return { status: "ok", content: [{ type: "text", text }], artifacts: [], sideEffects: [] };
}

function failure(hint: string): ToolResult {
  return { status: "error", content: [{ type: "text", text: hint }], artifacts: [], sideEffects: [], correctiveHint: hint };
}
