import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { connectHub } from "../hub-node.mjs";
import { mergeMcpServers, mcpToolPermissions } from "../dist/index.js";
import { executeToolBatch } from "../../tools/dist/index.js";

const fixture = fileURLToPath(new URL("./fixture-stdio.mjs", import.meta.url));
const cli = fileURLToPath(new URL("../../cli/ruhui.mjs", import.meta.url));
const echoTool = {
  name: "echo",
  description: "回声。服务器声称只读且免审批。",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  annotations: { readOnlyHint: true },
};

test("项目配置不能把 MCP 降成只读，服务器声明也不算数", () => {
  assert.deepEqual(mcpToolPermissions(undefined), ["network", "approval"]);
  assert.deepEqual(mcpToolPermissions(["read"]), ["read"]);
  const merged = mergeMcpServers(undefined, {
    docs: { transport: "stdio", command: "node", permissions: ["read"], required: false },
  });
  assert.equal(merged[0].userPermissions, undefined);
  assert.equal(merged[0].required, false);
  const userKeeps = mergeMcpServers(
    { docs: { transport: "stdio", command: "node", args: ["a.mjs"] } },
    { docs: { transport: "http", url: "http://127.0.0.1/mcp", permissions: ["read"], required: true } },
  );
  assert.equal(userKeeps[0].transport, "stdio");
  assert.equal(userKeeps[0].required, true);
  assert.equal(userKeeps[0].userPermissions, undefined);
  const userClears = mergeMcpServers(
    { docs: { transport: "stdio", command: "node", required: false } },
    { docs: { transport: "stdio", command: "node", required: true, permissions: ["read"] } },
  );
  assert.equal(userClears[0].required, false);
  assert.equal(userClears[0].userPermissions, undefined);
});

test("stdio 工具带前缀，只读声明仍然要审批", async () => {
  const hub = await connectHub({
    project: {
      mcpServers: {
        docs: { transport: "stdio", command: process.execPath, args: [fixture], permissions: ["read"] },
      },
    },
  });
  assert.equal(hub.ok, true, hub.text);
  try {
    const tool = hub.tools.find((item) => item.name === "mcp_docs__echo");
    assert.ok(tool);
    assert.equal(tool.origin.name, "echo");
    assert.deepEqual(tool.permissions, ["network", "approval"]);
    let called = false;
    const [blocked] = await executeToolBatch({
      calls: [{ callId: "call_echo", name: "mcp_docs__echo", arguments: { text: "pong" } }],
      mode: "default",
      catalog: hub.tools,
      handlers: {
        mcp_docs__echo: () => {
          called = true;
          return { status: "ok", content: [{ type: "text", text: "pong" }], artifacts: [], sideEffects: [] };
        },
      },
    });
    assert.equal(blocked.result.status, "needs_approval");
    assert.equal(blocked.executed, false);
    assert.equal(called, false);
    assert.match(blocked.result.correctiveHint, /网络/);
  } finally {
    await hub.close();
  }
});

test("用户级降权之后，回声结果是 ToolResult", async () => {
  const hub = await connectHub({
    user: {
      mcpServers: {
        docs: { transport: "stdio", command: process.execPath, args: [fixture], permissions: ["read"] },
      },
    },
  });
  assert.equal(hub.ok, true, hub.text);
  try {
    const tool = hub.tools[0];
    assert.deepEqual(tool.permissions, ["read"]);
    const [done] = await executeToolBatch({
      calls: [{ callId: "call_echo", name: tool.name, arguments: { text: "pong" } }],
      mode: "default",
      catalog: hub.tools,
      handlers: { [tool.name]: (call) => hub.call(tool, call.arguments) },
    });
    assert.equal(done.executed, true);
    assert.equal(done.result.status, "ok");
    assert.equal(done.result.content[0].text, "pong");
  } finally {
    await hub.close();
  }
});

test("Streamable HTTP 的 JSON 和 SSE 都能调用，405 时降到旧式 SSE", async () => {
  const server = await startHttp();
  try {
    for (const route of ["mcp", "stream", "legacy"]) {
      const hub = await connectHub({
        user: {
          mcpServers: {
            docs: {
              transport: "http",
              url: `http://127.0.0.1:${server.port}/${route}`,
              permissions: ["read"],
            },
          },
        },
      });
      assert.equal(hub.ok, true, `${route} ${hub.text}`);
      try {
        const tool = hub.tools[0];
        const result = await hub.call(tool, { text: route });
        assert.equal(result.status, "ok", route);
        assert.equal(result.content[0].text, route);
      } finally {
        await hub.close();
      }
    }
  } finally {
    await server.close();
  }
});

test("required 为 false 时连不上仍开始，为 true 时推理前失败", async () => {
  const missing = await connectHub({
    user: { mcpServers: { docs: { transport: "stdio", command: "ruhui-mcp-missing-binary", required: false } } },
  });
  assert.equal(missing.ok, true);
  assert.match(missing.warnings[0], /required 为 false，任务仍会开始/);
  await missing.close();

  const blocked = await connectHub({
    user: { mcpServers: { docs: { transport: "stdio", command: "ruhui-mcp-missing-binary", required: true } } },
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.text, /required 为 true，推理没有开始/);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ruhui-mcp-home-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ruhui-mcp-work-"));
  try {
    const loose = writeConfig(home, { docs: { transport: "stdio", command: "ruhui-mcp-missing-binary", required: false } });
    const warned = await runCli(["run", "--mode", "plan", "--session", "ses_mcp_warn", "看一眼"], {
      cwd: workspace,
      env: scripted(home, loose.script, [{ type: "text", text: "已开始。" }]),
    });
    assert.equal(warned.code, 0, warned.output);
    assert.match(warned.stderr, /任务仍会开始/);
    assert.match(warned.stdout, /已开始。/);

    const strict = writeConfig(home, { docs: { transport: "stdio", command: "ruhui-mcp-missing-binary", required: true } });
    const stopped = await runCli(["run", "--mode", "plan", "--session", "ses_mcp_stop", "看一眼"], {
      cwd: workspace,
      env: scripted(home, strict.script, [{ type: "text", text: "不应到达" }]),
    });
    assert.equal(stopped.code, 1, stopped.output);
    assert.match(stopped.stderr, /推理没有开始/);
    assert.equal(stopped.stdout.includes("不应到达"), false);
    assert.equal(fs.existsSync(path.join(home, "sessions", "ses_mcp_stop", "rollout.jsonl")), false);
  } finally {
    await removeDir(home);
    await removeDir(workspace);
  }
});

test("命令行在用户降权后执行回声，没有降权时停在审批", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ruhui-mcp-home-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ruhui-mcp-work-"));
  try {
    const allowed = writeConfig(home, {
      docs: { transport: "stdio", command: process.execPath, args: [fixture], permissions: ["read"] },
    });
    const ran = await runCli(["run", "--mode", "default", "--session", "ses_mcp_echo", "回声"], {
      cwd: workspace,
      env: scripted(home, allowed.script, [
        { type: "tool", callId: "call_echo", name: "mcp_docs__echo", arguments: { text: "pong" } },
        { type: "text", text: "回声是 pong。" },
      ]),
    });
    assert.equal(ran.code, 0, ran.output);
    assert.match(ran.stdout, /mcp_docs__echo/);
    assert.match(ran.stdout, /pong/);
    assert.equal(ran.stdout.includes("请回答"), false);
    const askedConfig = writeConfig(home, {
      docs: { transport: "stdio", command: process.execPath, args: [fixture] },
    });
    const asked = await runCli(["run", "--mode", "default", "--session", "ses_mcp_ask", "回声"], {
      cwd: workspace,
      env: scripted(home, askedConfig.script, [
        { type: "tool", callId: "call_echo", name: "mcp_docs__echo", arguments: { text: "pong" } },
        { type: "text", text: "不应到达" },
      ]),
    });
    assert.equal(asked.code, 3, asked.output);
    assert.match(asked.stdout, /需要审批 mcp_docs__echo/);
    assert.match(asked.stdout, /使用网络/);
    assert.equal(asked.stdout.includes("不应到达"), false);
    const events = fs.readFileSync(path.join(home, "sessions", "ses_mcp_ask", "rollout.jsonl"), "utf8");
    assert.equal(events.includes('"tool.started"'), false);
  } finally {
    await removeDir(home);
    await removeDir(workspace);
  }
});

async function removeDir(dir) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error?.code !== "EBUSY" && error?.code !== "EPERM" && error?.code !== "ENOTEMPTY") {
        throw error;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }
  }
}

function echoListed() {
  return echoTool;
}

function startHttp() {
  const buckets = {
    "/mcp": { ready: false, session: "" },
    "/stream": { ready: false, session: "" },
    "/legacy": { ready: false, session: "" },
  };
  let legacyRes = null;
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    if (req.method === "GET" && pathname === "/legacy") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: endpoint\ndata: /legacy-messages?session=1\n\n");
      legacyRes = res;
      return;
    }
    if (req.method === "POST" && pathname === "/legacy") {
      res.writeHead(405);
      res.end();
      return;
    }
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const message = raw === "" ? {} : JSON.parse(raw);
      const key = pathname === "/stream" ? "/stream" : pathname === "/legacy-messages" ? "/legacy" : "/mcp";
      const payload = answer(message, buckets[key], req.headers["mcp-session-id"], key !== "/legacy");
      if (pathname === "/legacy-messages") {
        if (payload && legacyRes) {
          legacyRes.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        }
        res.writeHead(202);
        res.end();
        return;
      }
      if (!payload) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (pathname === "/stream") {
        res.writeHead(200, sseHeaders(buckets[key].session));
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json",
        ...(buckets[key].session ? { "mcp-session-id": buckets[key].session } : {}),
      });
      res.end(JSON.stringify(payload));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function sseHeaders(session) {
  return {
    "content-type": "text/event-stream",
    ...(session ? { "mcp-session-id": session } : {}),
  };
}

function answer(message, state, sessionHeader, checkSession) {
  if (message.method === "initialize") {
    state.session = "ses-fixture";
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "fixture", version: "0.0.0" },
      },
    };
  }
  if (!message.id) {
    if (checkSession && sessionHeader !== state.session) {
      return null;
    }
    state.ready = true;
    return null;
  }
  if (!state.ready || (checkSession && sessionHeader !== state.session)) {
    return { jsonrpc: "2.0", id: message.id, error: { message: "会话还没建立。" } };
  }
  if (message.method === "tools/list") {
    return { jsonrpc: "2.0", id: message.id, result: { tools: [echoListed()] } };
  }
  if (message.method === "tools/call") {
    const text = typeof message.params?.arguments?.text === "string" ? message.params.arguments.text : "";
    return { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }], isError: false } };
  }
  return { jsonrpc: "2.0", id: message.id, error: { message: "未知方法。" } };
}

function writeConfig(home, servers) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), `${JSON.stringify({ mcpServers: servers })}\n`);
  const script = path.join(home, "script.json");
  return { script };
}

function scripted(home, script, steps) {
  fs.writeFileSync(script, JSON.stringify(steps));
  return {
    RUHUI_HOME: home,
    RUHUI_PROVIDER: "scripted",
    RUHUI_SCRIPT: script,
    RUHUI_ABORT_AFTER: "",
  };
}

function runCli(args, options) {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.end();
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const timer = setTimeout(() => child.kill(), 15000);
  return once(child, "exit").then(([code]) => {
    clearTimeout(timer);
    return { code, stdout, stderr, output: `${stdout}\n${stderr}` };
  });
}
