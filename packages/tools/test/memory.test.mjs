import assert from "node:assert/strict";
import test from "node:test";
import { maxMemoryLines } from "../../core/dist/index.js";
import { createMemoryHandlers, decideToolPolicy, executeToolBatch, memoryLineLimit, memoryTool } from "../dist/index.js";

test("行数上限与 core 一致，read 在 plan 可用，append 在 default 要询问", () => {
  assert.equal(memoryLineLimit, maxMemoryLines);
  assert.equal(decideToolPolicy("plan", memoryTool, { arguments: { action: "read" } }).decision, "allow");
  assert.equal(decideToolPolicy("plan", memoryTool, { arguments: { action: "append", topic: "a", text: "x", indexEntry: ".ruhui/memory/project/a.md" } }).decision, "deny");
  assert.equal(decideToolPolicy("default", memoryTool, { arguments: { action: "append", topic: "a", text: "x", indexEntry: ".ruhui/memory/project/a.md" } }).decision, "ask");
  assert.equal(decideToolPolicy("workspace-write", memoryTool, { arguments: { action: "append", topic: "a", text: "x", indexEntry: ".ruhui/memory/project/a.md" } }).decision, "allow");
});

test("追加只写主题和索引，用户主题不进项目目录，超限不写入", async () => {
  const files = new Map();
  const workspace = "D:/work/notes";
  const home = "C:/home/.ruhui";
  const handlers = createMemoryHandlers({
    workspace,
    home,
    join: (...parts) => parts.join("/").replaceAll("//", "/"),
    store: {
      read(absolutePath) {
        return files.has(absolutePath) ? files.get(absolutePath) : null;
      },
      append(absolutePath, text) {
        files.set(absolutePath, (files.get(absolutePath) ?? "") + text);
      },
      ensureParent() {},
    },
  });
  const [written] = await executeToolBatch({
    mode: "workspace-write",
    catalog: [memoryTool],
    calls: [{
      callId: "call_mem",
      name: "memory",
      arguments: {
        action: "append",
        topic: "decisions",
        text: "发布日是 2026-12-01",
        indexEntry: "- 发布日 → .ruhui/memory/project/decisions.md",
      },
    }],
    handlers,
  });
  assert.equal(written.result.status, "ok");
  assert.equal(files.get(`${workspace}/.ruhui/memory/project/decisions.md`).includes("发布日是 2026-12-01"), true);
  assert.equal(files.get(`${workspace}/.ruhui/memory/MEMORY.md`).includes(".ruhui/memory/project/decisions.md"), true);
  assert.equal([...files.keys()].some((key) => key.includes(`${workspace}/.ruhui/memory/user/`)), false);

  const [userWritten] = await executeToolBatch({
    mode: "workspace-write",
    catalog: [memoryTool],
    calls: [{
      callId: "call_user",
      name: "memory",
      arguments: {
        action: "append",
        scope: "user",
        topic: "prefs",
        text: "喜欢简短答复",
        indexEntry: "- 偏好 → memory/user/prefs.md",
      },
    }],
    handlers,
  });
  assert.equal(userWritten.result.status, "ok");
  assert.equal(files.get(`${home}/memory/user/prefs.md`).includes("喜欢简短答复"), true);
  assert.equal(files.get(`${home}/memory/MEMORY.md`).includes("memory/user/prefs.md"), true);
  assert.equal([...files.keys()].some((key) => key.startsWith(`${workspace}/`) && key.includes("/user/")), false);

  const [missingPath] = await executeToolBatch({
    mode: "workspace-write",
    catalog: [memoryTool],
    calls: [{
      callId: "call_bad",
      name: "memory",
      arguments: {
        action: "append",
        topic: "decisions",
        text: "另一条",
        indexEntry: "- 缺少主题路径",
      },
    }],
    handlers,
  });
  assert.equal(missingPath.executed, true);
  assert.equal(missingPath.result.status, "error");
  assert.equal(missingPath.result.correctiveHint.includes("必须包含主题路径"), true);

  const overflow = Array.from({ length: memoryLineLimit + 1 }, (_, index) => `- ${index}`).join("\n") + "\n";
  files.set(`${workspace}/.ruhui/memory/MEMORY.md`, overflow);
  const [blocked] = await executeToolBatch({
    mode: "plan",
    catalog: [memoryTool],
    calls: [{ callId: "call_over", name: "memory", arguments: { action: "read" } }],
    handlers,
  });
  assert.equal(blocked.result.status, "error");
  assert.equal(blocked.result.correctiveHint.includes("请先合并旧条目"), true);
  assert.equal(blocked.result.correctiveHint.includes(String(memoryLineLimit)), true);

  const [readTopic] = await executeToolBatch({
    mode: "plan",
    catalog: [memoryTool],
    calls: [{ callId: "call_topic", name: "memory", arguments: { action: "read", scope: "user", topic: "prefs" } }],
    handlers,
  });
  assert.equal(readTopic.result.status, "ok");
  assert.equal(textOf(readTopic.result).includes("喜欢简短答复"), true);
});

function textOf(result) {
  return result.content.map((block) => block.text ?? "").join("\n");
}
