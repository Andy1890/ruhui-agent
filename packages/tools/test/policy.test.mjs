import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { resolveMode } from "../../sdk/dist/index.js";
import { decideToolPolicy, executeToolBatch, mergeMode, phase0Tools } from "../dist/index.js";

const formatHint = "拒绝执行该命令：禁止格式化磁盘或修改分区。命令未执行。";
const writeAsk = "当前模式 default 需要审批后才能写入。调用未执行。";
const commandAsk = "当前模式 default 需要审批后才能执行命令。调用未执行。";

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

test("项目配置不能把模式放宽，命令行可以收紧或显式放宽", () => {
  const cases = [
    [{}, { ok: true, mode: "plan" }],
    [{ project: "workspace-write" }, { ok: true, mode: "plan" }],
    [{ project: "full" }, { ok: true, mode: "plan" }],
    [{ cli: "workspace-write", project: "plan" }, { ok: true, mode: "workspace-write" }],
    [{ user: "workspace-write", project: "plan" }, { ok: true, mode: "plan" }],
    [{ cli: "plan", user: "workspace-write" }, { ok: true, mode: "plan" }],
    [{ user: "workspace-write" }, { ok: true, mode: "workspace-write" }],
    [{ user: "default" }, { ok: true, mode: "default" }],
    [{ user: "full" }, { ok: true, mode: "full" }],
    [{ user: "full", project: "default" }, { ok: true, mode: "default" }],
    [{ user: "full", project: "workspace-write" }, { ok: true, mode: "workspace-write" }],
    [{ cli: "full", user: "plan", project: "plan" }, { ok: true, mode: "full" }],
  ];
  for (const [input, expected] of cases) {
    assert.deepEqual(mergeMode(input), expected);
    assert.deepEqual(resolveMode(input), expected);
  }
  assert.equal(mergeMode({ user: "auto" }).ok, false);
});

test("模式选择不读取终端", () => {
  const entry = fs.readFileSync(new URL("../../cli/ruhui.mjs", import.meta.url), "utf8");
  const agent = fs.readFileSync(new URL("../../sdk/agent-node.mjs", import.meta.url), "utf8");
  const command = fs.readFileSync(new URL("../../sdk/src/command.ts", import.meta.url), "utf8");
  for (const source of [entry, agent, command]) {
    assert.equal(source.includes("isTTY"), false);
  }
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
    mode: "full",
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
  assert.equal(denied.policy.decision, "deny");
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

test("default 询问写入和命令，full 放行工作区内的写入但不放行危险命令", async () => {
  const write = decideToolPolicy("default", tool("write_file"), {
    arguments: { path: "summary.md", content: "a" },
    rules: [{ source: "project", effect: "allow", tool: "write_file" }],
  });
  assert.equal(write.decision, "ask");
  assert.equal(write.step, 5);
  assert.equal(write.hint, writeAsk);

  const reading = decideToolPolicy("default", tool("read_file"), { arguments: { path: "a.md" } });
  assert.equal(reading.decision, "allow");
  assert.equal(reading.step, 4);

  const command = decideToolPolicy("default", tool("execute_command"), { arguments: { args: ["node", "--version"] } });
  assert.equal(command.decision, "ask");
  assert.equal(command.hint, commandAsk);

  let called = 0;
  const [asked] = await executeToolBatch({
    mode: "default",
    calls: [{ callId: "call_write", name: "write_file", arguments: { path: "summary.md", content: "a" } }],
    handlers: {
      write_file() {
        called += 1;
        return okResult("不应执行");
      },
    },
  });
  assert.equal(called, 0);
  assert.equal(asked.executed, false);
  assert.equal(asked.policy.decision, "ask");
  assert.equal(asked.result.status, "needs_approval");
  assert.equal(asked.result.correctiveHint, writeAsk);

  const [wrote] = await executeToolBatch({
    mode: "full",
    calls: [{ callId: "call_write", name: "write_file", arguments: { path: "summary.md", content: "a" } }],
    handlers: {
      write_file() {
        called += 1;
        return okResult("已写入");
      },
    },
  });
  assert.equal(called, 1);
  assert.equal(wrote.executed, true);
  assert.equal(wrote.policy.decision, "allow");

  const danger = decideToolPolicy("default", tool("execute_command"), { arguments: { args: ["format.com", "E:"] } });
  assert.equal(danger.decision, "deny");
  assert.equal(danger.step, 2);
  assert.equal(danger.hint, formatHint);

  const granted = decideToolPolicy("default", tool("write_file"), {
    arguments: { path: "summary.md", content: "a" },
    hash: "abc",
    grants: [{ tool: "write_file", hash: "abc", decision: "allow_session" }],
  });
  assert.equal(granted.decision, "allow");
  assert.equal(granted.step, 3);
  const mismatched = decideToolPolicy("default", tool("write_file"), {
    arguments: { path: "summary.md", content: "a" },
    hash: "abc",
    grants: [{ tool: "write_file", hash: "def", decision: "allow_session" }],
  });
  assert.equal(mismatched.decision, "ask");
  const stillDanger = decideToolPolicy("full", tool("execute_command"), {
    arguments: { args: ["format.com", "E:"] },
    hash: "abc",
    grants: [{ tool: "execute_command", hash: "abc", decision: "allow_session" }],
  });
  assert.equal(stillDanger.decision, "deny");
  assert.equal(stillDanger.step, 2);
});
