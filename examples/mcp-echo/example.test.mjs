import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runtimeVersion } from "../../packages/sdk/dist/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.join(here, "run.mjs");
const server = path.join(here, "server.mjs");

test("MCP 回声示例离线调用本地服务器，工具名带前缀", async () => {
  const source = fs.readFileSync(runner, "utf8");
  const serverSource = fs.readFileSync(server, "utf8");
  assert.equal(source.includes("RUHUI_PROVIDER"), true);
  assert.equal(source.includes("scripted"), true);
  assert.equal(source.includes("mcpServers"), true);
  assert.equal(source.includes("permissions"), true);
  assert.equal(serverSource.includes("protocolVersion"), true);
  assert.equal(serverSource.includes("readOnlyHint"), true);
  assert.equal(source.includes("内核沙箱"), false);
  const result = await runExample();
  assert.equal(result.code, 0, result.output);
  assert.equal(result.stdout.includes(`版本 ${runtimeVersion}`), true);
  assert.equal(result.stdout.includes("模式 plan"), true);
  assert.equal(result.stdout.includes("模式 default"), true);
  assert.equal(result.stdout.includes("沙箱 path-jail"), true);
  assert.equal(result.stdout.includes("mcp_echo__echo"), true);
  assert.equal(result.stdout.includes("pong"), true);
  assert.equal(result.stdout.includes("回声是 pong。"), true);
  assert.equal(result.stdout.includes("请回答"), false);
  assert.equal(result.stdout.includes("内核沙箱"), false);
});

function runExample() {
  const child = spawn(process.execPath, [runner], { cwd: here, windowsHide: true });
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
  const timer = setTimeout(() => child.kill(), 20000);
  return once(child, "exit").then(([code]) => {
    clearTimeout(timer);
    return { code, stdout, stderr, output: `${stdout}\n${stderr}` };
  });
}
