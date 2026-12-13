import { spawn } from "node:child_process";

const waitMs = 3000;

export function connectStdio(server) {
  const child = spawn(server.command, server.args, {
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  let nextId = 1;
  let buffer = "";
  let failed = "";
  let settled = false;
  child.on("error", (error) => {
    failed = error.code === "ENOENT" ? `找不到命令 ${server.command}。` : "进程无法启动。";
    settled = true;
    rejectAll(failed);
  });
  child.on("exit", () => {
    if (failed === "") {
      failed = "进程已退出。";
    }
    settled = true;
    rejectAll(failed);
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
      deliver(message);
    }
  });

  function rejectAll(text) {
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error(text));
    }
    pending.clear();
  }

  function deliver(message) {
    if (typeof message.id !== "number" || !pending.has(message.id)) {
      return;
    }
    const item = pending.get(message.id);
    pending.delete(message.id);
    clearTimeout(item.timer);
    if (message.error) {
      const text = typeof message.error.message === "string" ? message.error.message : "服务器返回错误。";
      item.reject(new Error(text));
      return;
    }
    item.resolve(message.result);
  }

  function request(method, params) {
    if (failed !== "") {
      return Promise.reject(new Error(failed));
    }
    const id = nextId;
    nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("等待响应超时。"));
      }, waitMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  function notify(method) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
    return Promise.resolve();
  }

  function closeChild() {
    if (settled || child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(), 1000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill();
    });
  }

  return openClient(server.name, request, notify, closeChild).catch(async (error) => {
    await closeChild();
    throw error;
  });
}

export async function openClient(name, request, notify, close) {
  const initialized = await request("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "pub.rh.agent", version: "0.0.0" },
  });
  if (!initialized || typeof initialized !== "object") {
    await close();
    throw new Error("初始化没有返回结果。");
  }
  await notify("notifications/initialized");
  const listed = await request("tools/list", {});
  const tools = listed && Array.isArray(listed.tools) ? listed.tools : [];
  return {
    name,
    tools,
    async call(toolName, args) {
      return request("tools/call", { name: toolName, arguments: args });
    },
    close,
  };
}
