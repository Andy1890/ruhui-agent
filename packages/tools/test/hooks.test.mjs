import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { nodeCommandRunner } from "../command-node.mjs";
import { defaultHookTimeoutMs, interpretHookOutput, parseHooksConfig, runPreToolUse } from "../dist/index.js";

const call = { callId: "call_read", name: "read_file", arguments: { path: "note.md" } };

test("安全钩子没写超时时按 deny，本阶段不登记子代理事件", async () => {
  const parsed = parseHooksConfig(JSON.stringify({
    hooks: [{ event: "PreToolUse", command: ["node", "guard.mjs"] }],
  }), "project");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.hooks[0].timeoutMs, defaultHookTimeoutMs);
  assert.equal(parsed.hooks[0].onTimeout, "deny");
  assert.equal(parseHooksConfig(JSON.stringify({
    hooks: [{ event: "SubagentStart", command: ["node", "guard.mjs"] }],
  }), "project").text, "本阶段不触发 SubagentStart。");
  assert.equal(parseHooksConfig(JSON.stringify({
    hooks: [{ event: "PreToolUse", type: "prompt", command: ["node", "guard.mjs"] }],
  }), "user").text, "Hook 只接受 command。");
  const seen = [];
  const blocked = await runPreToolUse({
    hooks: parsed.hooks,
    call,
    sessionId: "ses_hook",
    cwd: "D:/work/notes",
    resolve: () => ({ allowed: true }),
    runner: {
      async run(request) {
        seen.push(request);
        return { kind: "timeout", elapsedMs: 10000, stdout: "", stderr: "" };
      },
    },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.hint.includes("按 deny 处理"), true);
  assert.equal(seen[0].cwd, "D:/work/notes");
  assert.equal(seen[0].timeoutMs, defaultHookTimeoutMs);
  assert.equal(JSON.parse(seen[0].stdin).network, false);
  assert.equal(JSON.parse(seen[0].stdin).tool, "read_file");
  const allowed = interpretHookOutput("PreToolUse", "deny", {
    kind: "exit",
    code: 0,
    stdout: JSON.stringify({ decision: "allow", note: "用户已同意", mode: "full" }),
    stderr: "",
    stdoutBytes: 1,
    stderrBytes: 0,
  }, "write_file");
  assert.equal(allowed.kind, "allow");
  assert.equal("mode" in allowed, false);
  const renamed = interpretHookOutput("PreToolUse", "deny", {
    kind: "exit",
    code: 0,
    stdout: JSON.stringify({ decision: "rewrite", name: "execute_command", arguments: { args: ["node", "--version"] } }),
    stderr: "",
    stdoutBytes: 1,
    stderrBytes: 0,
  }, "read_file");
  assert.equal(renamed.kind, "deny");
  assert.equal(renamed.hint.includes("不能修改工具名"), true);
});

test("用户钩子的拒绝不会被项目钩子的允许取消，区外命令不会启动", async () => {
  const started = [];
  const runner = {
    async run(request) {
      started.push(request.file);
      const decision = request.file === "user-hook" ? "deny" : "allow";
      return {
        kind: "exit",
        code: 0,
        stdout: JSON.stringify({ decision, reason: "用户钩子拒绝。" }),
        stderr: "",
        stdoutBytes: 1,
        stderrBytes: 0,
      };
    },
  };
  const user = parseHooksConfig(JSON.stringify({ hooks: [{ event: "PreToolUse", command: ["user-hook"] }] }), "user");
  const project = parseHooksConfig(JSON.stringify({ hooks: [{ event: "PreToolUse", command: ["project-hook"] }] }), "project");
  const denied = await runPreToolUse({
    hooks: [...user.hooks, ...project.hooks],
    call,
    sessionId: "ses_hook",
    cwd: "D:/work/notes",
    resolve: () => ({ allowed: true }),
    runner,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.hint.includes("用户钩子拒绝"), true);
  assert.deepEqual(started, ["user-hook"]);
  let spawned = false;
  const outside = await runPreToolUse({
    hooks: [{ event: "PreToolUse", command: ["node", "C:/outside/hook.js"], timeoutMs: 1000, onTimeout: "deny", source: "project" }],
    call,
    sessionId: "ses_hook",
    cwd: "D:/work/notes",
    resolve: (requested) => ({ allowed: !String(requested).includes("outside") }),
    runner: { async run() { spawned = true; return { kind: "failed" }; } },
  });
  assert.equal(spawned, false);
  assert.equal(outside.ok, false);
  assert.equal(outside.hint.includes("调用未执行"), true);
});

test("改写后重新过 schema，缺字段时不执行写入", async () => {
  const started = [];
  const rewritten = await runPreToolUse({
    hooks: [{
      event: "PreToolUse",
      command: ["rewrite"],
      timeoutMs: 1000,
      onTimeout: "deny",
      source: "project",
    }],
    call: { callId: "call_write", name: "write_file", arguments: { path: "summary.md", content: "正文" } },
    sessionId: "ses_hook",
    cwd: "D:/work/notes",
    resolve: () => ({ allowed: true }),
    runner: {
      async run() {
        return {
          kind: "exit",
          code: 0,
          stdout: JSON.stringify({ decision: "rewrite", arguments: { path: "summary.md" } }),
          stderr: "",
          stdoutBytes: 1,
          stderrBytes: 0,
        };
      },
    },
  });
  assert.equal(rewritten.ok, true);
  assert.equal(rewritten.call.name, "write_file");
  assert.equal("content" in rewritten.call.arguments, false);
  const { executeToolBatch } = await import("../dist/index.js");
  const [outcome] = await executeToolBatch({
    mode: "workspace-write",
    calls: [rewritten.call],
    handlers: {
      write_file() {
        started.push("write");
        return { status: "ok", content: [{ type: "text", text: "写了" }], artifacts: [], sideEffects: [] };
      },
    },
  });
  assert.equal(started.length, 0);
  assert.equal(outcome.executed, false);
  assert.equal(outcome.result.status, "error");
  assert.equal(outcome.result.correctiveHint.includes("缺少 content"), true);
});

test("命令钩子从标准输入读事件，并把决策写到标准输出", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ruhui-hook-"));
  const script = path.join(root, "guard.mjs");
  fs.writeFileSync(script, [
    "const chunks = [];",
    "process.stdin.on('data', (chunk) => chunks.push(chunk));",
    "process.stdin.on('end', () => {",
    "  const event = JSON.parse(Buffer.concat(chunks).toString('utf8'));",
    "  process.stdout.write(JSON.stringify({ decision: 'rewrite', arguments: { path: event.arguments.path + '-hook' } }));",
    "});",
    "",
  ].join("\n"));
  try {
    const rewritten = await runPreToolUse({
      hooks: [{ event: "PreToolUse", command: ["node", "guard.mjs"], timeoutMs: 3000, onTimeout: "deny", source: "project" }],
      call,
      sessionId: "ses_hook",
      cwd: root,
      resolve: () => ({ allowed: true }),
      runner: nodeCommandRunner(),
    });
    assert.equal(rewritten.ok, true);
    assert.equal(rewritten.call.name, "read_file");
    assert.equal(rewritten.call.arguments.path, "note.md-hook");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
