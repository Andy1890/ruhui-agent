import assert from "node:assert/strict";
import test from "node:test";
import { assembleContext, inspectMemoryText, maxMemoryLines, presentMemory } from "../dist/index.js";

const profile = {
  id: "openai-compatible",
  contextWindow: 128000,
  supportsTools: true,
  supportsParallelTools: false,
  supportsStreaming: true,
  supportsImages: false,
};

test("200 行以内注入全文，超过则只提示并不带正文", () => {
  const ready = inspectMemoryText(".ruhui/memory/MEMORY.md", "一条记忆\n指向 project/a.md\n");
  assert.equal(ready.kind, "ready");
  assert.equal(ready.lines, 2);
  const shown = presentMemory(ready);
  assert.equal(shown.includes("一条记忆"), true);
  assert.equal(shown.includes(".ruhui/memory/MEMORY.md"), true);

  const body = Array.from({ length: maxMemoryLines + 1 }, (_, index) => `行${index + 1}`).join("\n");
  const overflow = inspectMemoryText(".ruhui/memory/MEMORY.md", `${body}\n`);
  assert.equal(overflow.kind, "overflow");
  assert.equal(overflow.lines, maxMemoryLines + 1);
  const notice = presentMemory(overflow);
  assert.equal(notice.includes("未注入全文"), true);
  assert.equal(notice.includes("行1"), false);
  assert.equal(presentMemory(inspectMemoryText(".ruhui/memory/MEMORY.md", null)), null);

  const assembled = assembleContext({
    profile,
    os: "windows",
    workspaceRoot: "D:/work/notes",
    date: "2026-12-13",
    network: false,
    sandbox: "path-jail",
    instructions: [],
    memory: overflow,
    tools: [],
    userText: "用户原话",
  });
  assert.equal(assembled.user, "用户原话");
  assert.equal(assembled.system.includes("长期记忆："), true);
  assert.equal(assembled.system.includes("未注入全文"), true);
  assert.equal(assembled.system.includes("行1"), false);
  assert.equal(assembled.system.includes("rollout.jsonl"), false);
});
