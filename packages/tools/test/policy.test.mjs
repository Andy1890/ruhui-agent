import assert from "node:assert/strict";
import test from "node:test";
import { phase1ModeText, resolveMode } from "../../sdk/dist/index.js";
import { decideToolPolicy, executeToolBatch, mergeMode, phase0Tools } from "../dist/index.js";

const formatHint = "拒绝执行该命令：禁止格式化磁盘或修改分区。命令未执行。";

function tool(name) {
  const found = phase0Tools.find((item) => item.name === name);
  if (!found) {
    throw new Error(name);
  }
  return found;
}

function okResult(text) {
  return { status: "ok", content: [{ type: "text", text }], artifacts: [], sideEffects: [] };
}

test("项目配置不能把模式放宽，命令行可以收紧", () => {
  const cases = [
    [{ project: "workspace-write" }, { ok: true, mode: "plan" }],
    [{ cli: "workspace-write", project: "plan" }, { ok: true, mode: "workspace-write" }],
    [{ user: "workspace-write", project: "plan" }, { ok: true, mode: "plan" }],
    [{ cli: "plan", user: "workspace-write" }, { ok: true, mode: "plan" }],
    [{ user: "workspace-write" }, { ok: true, mode: "workspace-write" }],
  ];
  for (const [input, expected] of cases) {
    assert.deepEqual(mergeMode(input), expected);
    assert.deepEqual(resolveMode(input), expected);
  }
  const projectFull = mergeMode({ project: "full" });
  const userDefault = mergeMode({ user: "default" });
  assert.equal(projectFull.ok, false);
  assert.equal(userDefault.ok, false);
  assert.equal(projectFull.text, phase1ModeText);
  assert.equal(userDefault.text, phase1ModeText);
});

test("裁决顺序固定：命令行拒绝先于危险命令，项目允许删不掉硬编码拒绝", async () => {
  const format = { args: ["format.com", "E:"] };
  const cli = decideToolPolicy("workspace-write", tool("execute_command"), {
    arguments: format,
    rules: [{ source: "cli", effect: "deny", tool: "execute_command" }],
  });
  assert.equal(cli.step, 1);
  assert.equal(cli.decision, "deny");
  assert.equal(cli.hint.includes("命令行"), true);

  const userKept = decideToolPolicy("workspace-write", tool("read_file"), {
    arguments: { path: "a.md" },
    rules: [
      { source: "user", effect: "deny", tool: "read_file" },
      { source: "project", effect: "allow", tool: "read_file" },
    ],
  });
  assert.equal(userKept.step, 1);
  assert.equal(userKept.hint.includes("用户配置"), true);

  const projectAdded = decideToolPolicy("workspace-write", tool("list_dir"), {
    arguments: { path: "." },
    rules: [{ source: "project", effect: "deny", tool: "list_dir" }],
  });
  assert.equal(projectAdded.step, 1);
  assert.equal(projectAdded.hint.includes("项目配置"), true);

  let called = 0;
  const [denied] = await executeToolBatch({
    mode: "workspace-write",
    rules: [{ source: "project", effect: "allow", tool: "execute_command" }],
    calls: [{ callId: "call_format", name: "execute_command", arguments: format }],
    handlers: {
      execute_command() {
        called += 1;
        return okResult("不应执行");
      },
    },
  });
  assert.equal(called, 0);
  assert.equal(denied.executed, false);
  assert.equal(denied.policy.step, 2);
  assert.equal(denied.result.status, "denied");
  assert.equal(denied.result.correctiveHint, formatHint);
  assert.equal(denied.result.correctiveHint.includes("编码"), false);
  assert.equal(denied.result.correctiveHint.includes("空格"), false);

  const planned = decideToolPolicy("plan", tool("write_file"), {
    arguments: { path: "summary.md", content: "a" },
    rules: [{ source: "project", effect: "allow", tool: "write_file" }],
  });
  assert.equal(planned.step, 4);
  assert.equal(planned.decision, "deny");
  assert.equal(planned.hint.includes("--mode workspace-write"), true);
});
