import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { approvalHash } from "../../core/approval-node.mjs";
import { createAgentRuntime } from "../../sdk/serve-adapter.mjs";
import { createAppServer, initializeResult, parseLine, protocolName, rpcMethods, rpcNotifications } from "../dist/index.js";

const notes = fileURLToPath(new URL("../../../evals/fixtures/notes", import.meta.url));
const cli = fileURLToPath(new URL("../../cli/ruhui.mjs", import.meta.url));
const summaryBody = ["# 笔记摘要", "", "- 发布日期：2026-12-01", "- 负责人：周宁", "- 预算上限：2 万元，不包含差旅。", ""].join("\n");
const finalText = "已生成 summary.md。发布日期为 2026-12-01，负责人为周宁，预算上限为 2 万元。";

test("initialize 能力与 Phase 1 样例一致", () => {
  const result = initializeResult();
  assert.equal(result.protocol, protocolName);
  assert.equal(result.protocolVersion, "0.0");
  assert.deepEqual(result.capabilities.methods, [...rpcMethods]);
  assert.deepEqual(result.capabilities.notifications, [...rpcNotifications]);
  assert.equal(result.capabilities.methods.includes("approval.respond"), true);
  assert.equal(result.capabilities.notifications.includes("approval.requested"), true);
});

test("stdio App Server：turn.start 立即 accepted，随后通知与样例同序", async () => {
  const fixture = stage();
  try {
    const script = [
      { type: "tool", callId: "call_list", name: "list_dir", arguments: { path: "." } },
      { type: "tool", callId: "call_read_1", name: "read_file", arguments: { path: "2026-11-01.md" } },
      { type: "tool", callId: "call_read_2", name: "read_file", arguments: { path: "2026-11-02.md" } },
      {
        type: "tool",
        callId: "call_write",
        name: "write_file",
        arguments: { path: "summary.md", content: summaryBody },
      },
      { type: "text", text: finalText },
    ];
    const client = await connect(fixture, script);
    try {
      const init = await client.request("initialize", {
        protocol: protocolName,
        client: { name: "test", version: "0.0.0" },
      });
      assert.equal(init.protocol, protocolName);
      assert.equal(init.capabilities.methods.includes("session.resume"), true);

      const session = await client.request("session.create", {
        workspaceRoot: fixture.workspace,
        mode: "workspace-write",
      });
      assert.equal(/^ses_/.test(session.sessionId), true);
      assert.equal(session.mode, "workspace-write");

      const started = await client.request("turn.start", {
        sessionId: session.sessionId,
        input: { text: "阅读本目录的笔记，生成 summary.md" },
        budget: { maxToolCalls: 80 },
      });
      assert.equal(started.status, "accepted");
      assert.equal(started.sessionId, session.sessionId);
      assert.equal(/^trn_/.test(started.turnId), true);

      const turnStarted = await client.waitNotification("turn.started");
      assert.equal(turnStarted.sessionId, session.sessionId);
      assert.equal(turnStarted.turnId, started.turnId);

      const completed = await client.waitNotification("turn.completed");
      assert.equal(completed.status, "completed");
      assert.equal(completed.text, finalText);
      assert.equal(fs.existsSync(path.join(fixture.workspace, "summary.md")), true);

      const types = client.notifications.map((item) => item.method);
      assert.equal(types[0], "turn.started");
      assert.equal(types.includes("tool.started"), true);
      assert.equal(types.includes("message.delta"), true);
      assert.equal(types.at(-1), "turn.completed");
      assert.equal(types.indexOf("message.delta") < types.indexOf("turn.completed"), true);
    } finally {
      await client.close();
    }
  } finally {
    fixture.cleanup();
  }
});

test("审批通知后 approval.respond 可放行写入", async () => {
  const fixture = stage();
  try {
    const content = summaryBody;
    const script = [
      { type: "tool", callId: "call_write", name: "write_file", arguments: { path: "summary.md", content } },
      { type: "text", text: finalText },
    ];
    const client = await connect(fixture, script);
    try {
      await client.request("initialize", { protocol: protocolName, client: { name: "test", version: "0.0.0" } });
      const session = await client.request("session.create", {
        workspaceRoot: fixture.workspace,
        mode: "default",
      });
      const started = await client.request("turn.start", {
        sessionId: session.sessionId,
        input: { text: "写摘要" },
      });
      const asked = await client.waitNotification("approval.requested");
      assert.equal(asked.name, "write_file");
      assert.equal(asked.hash, approvalHash("write_file", { path: "summary.md", content }));
      assert.equal(fs.existsSync(path.join(fixture.workspace, "summary.md")), false);

      const answered = await client.request("approval.respond", {
        sessionId: session.sessionId,
        turnId: started.turnId,
        callId: asked.callId,
        hash: asked.hash,
        decision: "allow_once",
      });
      assert.equal(answered.accepted, true);

      const completed = await client.waitNotification("turn.completed");
      assert.equal(completed.status, "completed");
      assert.equal(fs.existsSync(path.join(fixture.workspace, "summary.md")), true);
    } finally {
      await client.close();
    }
  } finally {
    fixture.cleanup();
  }
});

test("断线后 session.resume 接上挂起审批，不把断线当失败", async () => {
  const fixture = stage();
  try {
    const content = summaryBody;
    const scriptPath = path.join(fixture.root, "script.json");
    fs.writeFileSync(
      scriptPath,
      JSON.stringify([
        { type: "tool", callId: "call_write", name: "write_file", arguments: { path: "summary.md", content } },
        { type: "text", text: finalText },
      ]),
      "utf8",
    );

    const first = await connect(fixture, null, scriptPath);
    let sessionId = "";
    let hash = "";
    let callId = "";
    try {
      await first.request("initialize", { protocol: protocolName, client: { name: "test", version: "0.0.0" } });
      const session = await first.request("session.create", {
        workspaceRoot: fixture.workspace,
        mode: "default",
        sessionId: "ses_resume_rpc",
      });
      sessionId = session.sessionId;
      await first.request("turn.start", {
        sessionId,
        input: { text: "写摘要" },
      });
      const asked = await first.waitNotification("approval.requested");
      hash = asked.hash;
      callId = asked.callId;
    } finally {
      await first.close();
    }

    assert.equal(fs.existsSync(path.join(fixture.workspace, "summary.md")), false);

    const second = await connect(fixture, null, scriptPath);
    try {
      await second.request("initialize", { protocol: protocolName, client: { name: "test", version: "0.0.0" } });
      const resumed = await second.request("session.resume", { sessionId });
      assert.equal(resumed.sessionId, sessionId);
      assert.equal(resumed.pending?.kind, "approval");
      assert.equal(resumed.pending?.hash, hash);
      const askedAgain = second.notifications.find((item) => item.method === "approval.requested");
      assert.equal(askedAgain?.params?.hash, hash);

      await second.request("approval.respond", {
        sessionId,
        turnId: resumed.pending.turnId,
        callId,
        hash,
        decision: "allow_once",
      });
      const completed = await second.waitNotification("turn.completed");
      assert.equal(completed.status, "completed");
      assert.equal(fs.existsSync(path.join(fixture.workspace, "summary.md")), true);
    } finally {
      await second.close();
    }
  } finally {
    fixture.cleanup();
  }
});

test("ruhui serve 可走命令入口", async () => {
  const fixture = stage();
  try {
    const scriptPath = path.join(fixture.root, "script.json");
    fs.writeFileSync(scriptPath, JSON.stringify([{ type: "text", text: "pong" }]), "utf8");
    const child = spawn(process.execPath, [cli, "serve"], {
      cwd: fixture.workspace,
      env: {
        ...process.env,
        RUHUI_HOME: fixture.home,
        RUHUI_PROVIDER: "scripted",
        RUHUI_SCRIPT: scriptPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const client = wrapProcess(child);
    try {
      const init = await client.request("initialize", {
        protocol: protocolName,
        client: { name: "ruhui-cli", version: "0.0.0" },
      });
      assert.equal(init.server.name, "pub.rh.agent");
      const session = await client.request("session.create", {
        workspaceRoot: fixture.workspace,
        mode: "plan",
      });
      await client.request("turn.start", {
        sessionId: session.sessionId,
        input: { text: "ping" },
      });
      const completed = await client.waitNotification("turn.completed");
      assert.equal(completed.text, "pong");
    } finally {
      child.stdin.end();
      await client.close();
    }
  } finally {
    fixture.cleanup();
  }
});

test("createAppServer 在未 initialize 时拒绝其它方法", async () => {
  const messages = [];
  const server = createAppServer({
    runtime: createAgentRuntime(),
    home: os.tmpdir(),
  });
  await server.handle({ jsonrpc: "2.0", id: 1, method: "session.create", params: {} }, (message) => messages.push(message));
  assert.equal(messages[0].error.message.includes("initialize"), true);
  assert.equal(parseLine("{").ok, false);
});

function stage() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ruhui-server-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(home, { recursive: true });
  fs.cpSync(notes, workspace, { recursive: true });
  return {
    root,
    home,
    workspace,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

async function connect(fixture, script, scriptPath) {
  let resolvedScript = scriptPath;
  if (Array.isArray(script)) {
    resolvedScript = path.join(fixture.root, `script-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    fs.writeFileSync(resolvedScript, JSON.stringify(script), "utf8");
  }
  const child = spawn(process.execPath, ["--input-type=module", "-e", serveSource()], {
    cwd: fixture.workspace,
    env: {
      ...process.env,
      RUHUI_HOME: fixture.home,
      RUHUI_PROVIDER: "scripted",
      RUHUI_SCRIPT: resolvedScript,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  return wrapProcess(child);
}

function serveSource() {
  const adapter = pathToFileURL(fileURLToPath(new URL("../../sdk/serve-adapter.mjs", import.meta.url))).href;
  return `import { serveMain } from ${JSON.stringify(adapter)};
await serveMain({ stdin: process.stdin, stdout: process.stdout, env: process.env });
`;
}

function wrapProcess(child) {
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  const waiters = [];
  let failed = "";

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    failed += chunk;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
      if (line === "") {
        continue;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof message.method === "string" && message.id === undefined) {
        notifications.push(message);
        const ready = waiters.filter((item) => item.method === message.method);
        for (const item of ready) {
          item.resolve(message.params);
        }
        for (const item of ready) {
          const at = waiters.indexOf(item);
          if (at !== -1) {
            waiters.splice(at, 1);
          }
        }
        continue;
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const item = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) {
          item.reject(new Error(message.error.message ?? "RPC 错误"));
        } else {
          item.resolve(message.result);
        }
      }
    }
  });

  return {
    notifications,
    request(method, params) {
      const id = nextId;
      nextId += 1;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    waitNotification(method, timeoutMs = 10000) {
      const existing = notifications.find((item) => item.method === method);
      if (existing) {
        return Promise.resolve(existing.params);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const at = waiters.findIndex((item) => item.resolve === resolve);
          if (at !== -1) {
            waiters.splice(at, 1);
          }
          reject(new Error(`等待 ${method} 超时。${failed}`));
        }, timeoutMs);
        waiters.push({
          method,
          resolve: (params) => {
            clearTimeout(timer);
            resolve(params);
          },
        });
      });
    },
    async close() {
      if (!child.killed) {
        child.stdin.end();
        child.kill();
      }
      await new Promise((resolve) => child.once("exit", resolve));
    },
  };
}
