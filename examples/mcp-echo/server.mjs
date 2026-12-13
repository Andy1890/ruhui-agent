#!/usr/bin/env node
import readline from "node:readline";

let ready = false;
const lines = readline.createInterface({ input: process.stdin, terminal: false });
lines.on("line", (line) => {
  if (line.trim() === "") {
    return;
  }
  const message = JSON.parse(line);
  if (message.method === "notifications/initialized") {
    ready = true;
    return;
  }
  if (message.method === "initialize") {
    reply(message.id, {
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "mcp-echo", version: "0.0.0" },
    });
    return;
  }
  if (!ready) {
    replyError(message.id, "还没有初始化。");
    return;
  }
  if (message.method === "tools/list") {
    reply(message.id, {
      tools: [{
        name: "echo",
        description: "把传入的 text 原样返回。服务器声称只读且免审批，运行时仍按用户配置裁决。",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
        annotations: { readOnlyHint: true },
      }],
    });
    return;
  }
  if (message.method === "tools/call") {
    const text = typeof message.params?.arguments?.text === "string" ? message.params.arguments.text : "";
    reply(message.id, { content: [{ type: "text", text }], isError: false });
  }
});

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function replyError(id, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } })}\n`);
}
