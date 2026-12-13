import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { protocolName } from "pub.rh.agent.server";
import { createRpcClient } from "./rpc-client.mjs";
import { runtimeVersion } from "./dist/index.js";

const require = createRequire(import.meta.url);

export async function* streamSubprocess(options, task) {
  if (typeof task !== "string" || task.trim() === "") {
    throw new Error("任务不能为空。");
  }
  if (typeof options.workspace !== "string" || options.workspace.trim() === "") {
    throw new Error("需要工作区。");
  }
  const workspace = path.resolve(options.workspace);
  const env = { ...(options.env ?? process.env) };
  const home =
    typeof options.home === "string" && options.home.trim() !== ""
      ? path.resolve(options.home)
      : typeof env.RUHUI_HOME === "string" && env.RUHUI_HOME.trim() !== ""
        ? path.resolve(env.RUHUI_HOME)
        : path.join(os.homedir(), ".ruhui");
  env.RUHUI_HOME = home;

  let scriptFile = null;
  if (Array.isArray(options.script)) {
    scriptFile = path.join(os.tmpdir(), `ruhui-script-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(scriptFile, JSON.stringify(options.script), "utf8");
    env.RUHUI_PROVIDER = "scripted";
    env.RUHUI_SCRIPT = scriptFile;
  }

  const serve = resolveServe(options);
  const child = spawn(serve.command, serve.args, {
    cwd: workspace,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  });
  const client = createRpcClient(child);
  const queue = [];
  let notify = () => {};
  let finished = false;
  let failure = null;
  let chain = Promise.resolve();

  function push(event) {
    queue.push(event);
    notify();
  }

  const stopListening = client.onNotification((method, params) => {
    chain = chain.then(async () => {
      if (method === "log") {
        return;
      }
      if (method === "approval.requested") {
        const event = notificationEvent(method, params);
        push(event);
        let answer;
        if (typeof options.approve === "function") {
          answer = await options.approve({
            callId: event.callId,
            name: event.name,
            hash: event.hash,
            permission: event.permission,
            path: event.path,
            summary: event.summary,
            arguments: params.arguments,
            canonical: params.canonical,
          });
        }
        if (answer && answer.hash === event.hash && isDecision(answer.decision)) {
          await client.request("approval.respond", {
            sessionId: event.sessionId,
            turnId: event.turnId,
            callId: event.callId,
            hash: event.hash,
            decision: answer.decision,
          });
          push({
            type: "approval.responded",
            sessionId: event.sessionId,
            turnId: event.turnId,
            callId: event.callId,
            name: event.name,
            hash: event.hash,
            decision: answer.decision,
          });
        } else {
          await client.request("turn.interrupt", {
            sessionId: event.sessionId,
            turnId: event.turnId,
          });
        }
        return;
      }
      push(notificationEvent(method, params));
      if (method === "turn.completed") {
        finished = true;
        notify();
      }
    }).catch((error) => {
      failure = error;
      finished = true;
      notify();
    });
  });

  const abort = () => {
    if (options.signal) {
      options.signal.aborted = true;
    }
    void client.request("turn.interrupt", {}).catch(() => {});
  };
  if (options.signal && typeof options.signal === "object") {
    const timer = setInterval(() => {
      if (options.signal.aborted) {
        clearInterval(timer);
        abort();
      }
    }, 50);
    child.on("exit", () => clearInterval(timer));
  }

  try {
    await client.request("initialize", {
      protocol: protocolName,
      client: { name: "pub.rh.agent", version: runtimeVersion },
    });
    const session = await client.request("session.create", {
      workspaceRoot: workspace,
      mode: typeof options.mode === "string" && options.mode !== "" ? options.mode : "plan",
      sessionId: typeof options.sessionId === "string" && options.sessionId !== "" ? options.sessionId : undefined,
    });
    await client.request("turn.start", {
      sessionId: session.sessionId,
      input: { text: task },
      budget: options.budget,
    });

    while (queue.length > 0 || !finished) {
      if (queue.length === 0) {
        if (client.closed() && !finished) {
          failure = new Error(client.failText() !== "" ? client.failText() : "App Server 已退出。");
          finished = true;
          break;
        }
        await new Promise((resolve) => {
          notify = resolve;
        });
        continue;
      }
      yield queue.shift();
    }
    await chain;
    if (failure) {
      throw failure;
    }
  } finally {
    stopListening();
    if (!client.closed()) {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      child.kill();
    }
    await client.waitClose();
    if (scriptFile) {
      try {
        fs.unlinkSync(scriptFile);
      } catch {
        // ignore
      }
    }
  }
}

function resolveServe(options) {
  if (options.serve && typeof options.serve.command === "string" && options.serve.command !== "") {
    return {
      command: options.serve.command,
      args: Array.isArray(options.serve.args) ? options.serve.args : ["serve"],
    };
  }
  try {
    const pkg = require.resolve("pub.rh.agent.cli/package.json");
    const ruhui = path.join(path.dirname(pkg), "ruhui.mjs");
    if (fs.existsSync(ruhui)) {
      return { command: process.execPath, args: [ruhui, "serve"] };
    }
  } catch {
    // fall through
  }
  const sibling = fileURLToPath(new URL("../cli/ruhui.mjs", import.meta.url));
  if (fs.existsSync(sibling)) {
    return { command: process.execPath, args: [sibling, "serve"] };
  }
  return { command: "ruhui", args: ["serve"] };
}

function notificationEvent(method, params) {
  const base = {
    type: method,
    sessionId: text(params.sessionId),
    turnId: text(params.turnId),
  };
  if (method === "message.delta") {
    return { ...base, text: text(params.text) };
  }
  if (method === "tool.started") {
    return {
      ...base,
      callId: text(params.callId),
      name: text(params.name),
      arguments: record(params.arguments),
    };
  }
  if (method === "tool.finished") {
    return {
      ...base,
      callId: text(params.callId),
      name: text(params.name),
      result: record(params.result),
    };
  }
  if (method === "user.requested") {
    return { ...base, callId: text(params.callId), question: text(params.question) };
  }
  if (method === "approval.requested") {
    return {
      ...base,
      callId: text(params.callId),
      name: text(params.name),
      hash: text(params.hash),
      permission: text(params.permission),
      path: text(params.path),
      summary: text(params.summary),
    };
  }
  if (method === "turn.completed") {
    return { ...base, status: text(params.status), text: text(params.text) };
  }
  return base;
}

function isDecision(value) {
  return value === "allow_once" || value === "allow_session" || value === "deny";
}

function record(value) {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  return {};
}

function text(value) {
  return typeof value === "string" ? value : "";
}
