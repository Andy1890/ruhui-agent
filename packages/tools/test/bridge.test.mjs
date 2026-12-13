import assert from "node:assert/strict";
import test from "node:test";
import {
  bridgeSearchLimit,
  createBridgeHandlers,
  describeDeferredTool,
  executeToolBatch,
  mergeBridgeLimits,
  phase0Tools,
  presentTools,
  schemaTokenEstimate,
  searchDeferredTools,
} from "../dist/index.js";

test("未超过阈值时放入全部 schema", () => {
  const shown = presentTools(phase0Tools, { contextWindow: 128000, maxCount: 40, maxSchemaPercent: 10 });
  assert.equal(shown.bridged, false);
  assert.deepEqual(shown.tools.map((tool) => tool.name), phase0Tools.map((tool) => tool.name));
  assert.equal(shown.tools.some((tool) => tool.schema.includes("\"content\"")), true);
});

test("数量或 schema 估计超过阈值时只放三座桥", () => {
  const many = Array.from({ length: 41 }, (_, index) => fake(`extra_${index}`, "普通描述"));
  const counted = presentTools(many, { contextWindow: 128000, maxCount: 40, maxSchemaPercent: 10 });
  assert.equal(counted.bridged, true);
  assert.deepEqual(counted.tools.map((tool) => tool.name), ["tool_search", "tool_describe", "tool_call"]);
  assert.equal(counted.tools.some((tool) => tool.schema.includes("extra_")), false);

  const heavy = fake("alpha", "甲", { type: "object", properties: { note: { type: "string", description: "x".repeat(80) } }, additionalProperties: false });
  const tokens = schemaTokenEstimate(heavy);
  const exact = presentTools([heavy], { contextWindow: tokens * 10, maxCount: 40, maxSchemaPercent: 10 });
  assert.equal(exact.bridged, false);
  const over = presentTools([heavy], { contextWindow: tokens * 10 - 1, maxCount: 40, maxSchemaPercent: 10 });
  assert.equal(over.bridged, true);
});

test("项目配置只能把工具桥阈值改小", () => {
  assert.deepEqual(mergeBridgeLimits(undefined, undefined), { maxCount: 40, maxSchemaPercent: 10 });
  assert.deepEqual(mergeBridgeLimits({ tools: { bridge: { maxCount: 8 } } }, undefined), { maxCount: 8, maxSchemaPercent: 10 });
  assert.deepEqual(
    mergeBridgeLimits({ tools: { bridge: { maxCount: 30, maxSchemaPercent: 20 } } }, { tools: { bridge: { maxCount: 12, maxSchemaPercent: 50 } } }),
    { maxCount: 12, maxSchemaPercent: 20 },
  );
  assert.deepEqual(mergeBridgeLimits(undefined, { tools: { bridge: { maxCount: 80, maxSchemaPercent: 90 } } }), { maxCount: 40, maxSchemaPercent: 10 });
});

test("检索是 BM25 加精确名称，同样的目录两次结果相同", () => {
  const tools = [fake("notes", "zzz"), fake("other", "notes notes notes"), fake("minutes", "读取会议纪要")];
  const once = searchDeferredTools(tools, "notes").map((tool) => tool.name);
  const twice = searchDeferredTools(tools, "notes").map((tool) => tool.name);
  assert.deepEqual(once, twice);
  assert.equal(once[0], "notes");
  assert.equal(searchDeferredTools(tools, "纪要")[0].name, "minutes");
  assert.deepEqual(searchDeferredTools([fake("alpha", "独有标记甲")], "独有标记甲").map((tool) => tool.name), ["alpha"]);
  assert.deepEqual(searchDeferredTools([fake("beta", "别的")], "独有标记甲"), []);
});

test("来源名可以检索，精确命中最多返回 8 个", () => {
  const echo = fake("mcp_docs__echo", "回声", { type: "object", additionalProperties: true }, { kind: "mcp", source: "docs", name: "echo" });
  assert.equal(searchDeferredTools([echo, fake("other", "无关")], "docs")[0].name, "mcp_docs__echo");
  const many = Array.from({ length: bridgeSearchLimit + 1 }, (_, index) => fake(
    `item_${index}`,
    "无关",
    { type: "object", additionalProperties: true },
    { kind: "mcp", source: "box", name: "echo" },
  ));
  const found = searchDeferredTools(many, "echo");
  assert.equal(found.length, bridgeSearchLimit);
  assert.deepEqual(found.map((tool) => tool.name), many.map((tool) => tool.name).sort().slice(0, bridgeSearchLimit));
});

test("子会话看不见未授权工具，也不能靠桥执行", async () => {
  const hidden = fake("vault", "机密金库", {
    type: "object",
    properties: { token: { type: "string" } },
    additionalProperties: false,
  });
  const tools = [...phase0Tools, hidden];
  const described = describeDeferredTool(tools, "vault", ["read_file"]);
  assert.equal(described.includes("token"), false);
  assert.equal(described.includes("机密"), false);
  assert.match(described, /未知工具 vault/);
  assert.deepEqual(searchDeferredTools(tools, "vault", ["read_file"]), []);
  const shown = presentTools(tools, { contextWindow: 128000, maxCount: 40, maxSchemaPercent: 10, authorized: ["read_file"] });
  assert.equal(shown.bridged, false);
  assert.deepEqual(shown.tools.map((tool) => tool.name), ["read_file"]);

  let called = false;
  const handlers = {
    write_file() {
      called = true;
      return ok("不应写入");
    },
    vault() {
      called = true;
      return ok("不应打开");
    },
  };
  const [direct] = await executeToolBatch({
    mode: "workspace-write",
    authorized: ["read_file"],
    calls: [{ callId: "call_direct", name: "write_file", arguments: { path: "a.md", content: "x" } }],
    handlers,
  });
  const [bridged] = await executeToolBatch({
    mode: "full",
    authorized: ["read_file"],
    calls: [{ callId: "call_vault", name: "tool_call", arguments: { name: "vault", arguments: { token: "abc" } } }],
    handlers,
  });
  assert.equal(called, false);
  assert.equal(direct.executed, false);
  assert.equal(bridged.executed, false);
  assert.match(direct.result.correctiveHint, /未知工具/);
  assert.equal(bridged.result.correctiveHint.includes("token"), false);
});

test("tool_call 走真实工具的权限和并发", async () => {
  let writes = 0;
  const [asked] = await executeToolBatch({
    mode: "default",
    calls: [{ callId: "call_write", name: "tool_call", arguments: { name: "write_file", arguments: { path: "summary.md", content: "a" } } }],
    handlers: {
      write_file() {
        writes += 1;
        return ok("写了");
      },
    },
  });
  assert.equal(writes, 0);
  assert.equal(asked.name, "write_file");
  assert.equal(asked.result.status, "needs_approval");

  const [denied] = await executeToolBatch({
    mode: "plan",
    calls: [{ callId: "call_plan", name: "tool_call", arguments: { name: "write_file", arguments: { path: "summary.md", content: "a" } } }],
    handlers: {
      write_file() {
        writes += 1;
        return ok("写了");
      },
    },
  });
  assert.equal(writes, 0);
  assert.equal(denied.result.status, "denied");

  const [bridge] = await executeToolBatch({
    mode: "plan",
    calls: [{ callId: "call_self", name: "tool_call", arguments: { name: "tool_search", arguments: { query: "read" } } }],
    handlers: createBridgeHandlers({ tools: phase0Tools }),
  });
  assert.equal(bridge.executed, false);
  assert.match(bridge.result.correctiveHint, /不能通过工具桥调用 tool_search/);

  let active = 0;
  let maxActive = 0;
  const read = async (call) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await delay(call.arguments.path === "slow.md" ? 30 : 0);
    active -= 1;
    return ok(call.arguments.path);
  };
  const parallel = await executeToolBatch({
    mode: "plan",
    calls: [
      { callId: "call_slow", name: "tool_call", arguments: { name: "read_file", arguments: { path: "slow.md" } } },
      { callId: "call_fast", name: "tool_call", arguments: { name: "read_file", arguments: { path: "fast.md" } } },
    ],
    handlers: { read_file: read },
  });
  assert.equal(maxActive, 2);
  assert.deepEqual(parallel.map((item) => item.result.content[0].text), ["slow.md", "fast.md"]);

  const order = [];
  const write = async (call) => {
    order.push(`start:${call.arguments.path}`);
    await delay(15);
    order.push(`end:${call.arguments.path}`);
    return ok(call.arguments.path);
  };
  await executeToolBatch({
    mode: "workspace-write",
    calls: [
      { callId: "call_a", name: "tool_call", arguments: { name: "write_file", arguments: { path: "a.md", content: "a" } } },
      { callId: "call_b", name: "tool_call", arguments: { name: "write_file", arguments: { path: "b.md", content: "b" } } },
    ],
    handlers: { write_file: write },
  });
  assert.deepEqual(order, ["start:a.md", "end:a.md", "start:b.md", "end:b.md"]);
});

test("tool_search 和 tool_describe 在 plan 中可读，不返回未检索到的 schema", async () => {
  const handlers = createBridgeHandlers({ tools: phase0Tools });
  const [found] = await executeToolBatch({
    mode: "plan",
    calls: [{ callId: "call_find", name: "tool_search", arguments: { query: "read_file" } }],
    handlers,
  });
  assert.equal(found.executed, true);
  assert.match(found.result.content[0].text, /^read_file\n/);
  assert.equal(found.result.content[0].text.includes("\"content\""), false);
  const [described] = await executeToolBatch({
    mode: "plan",
    calls: [{ callId: "call_schema", name: "tool_describe", arguments: { name: "read_file" } }],
    handlers,
  });
  assert.equal(described.result.content[0].text.includes("\"path\""), true);
});

function fake(name, description, inputSchema = { type: "object", additionalProperties: true }, origin) {
  return {
    name,
    description,
    inputSchema,
    permissions: ["read"],
    concurrency: "parallel",
    aliases: [],
    ...(origin ? { origin } : {}),
  };
}

function ok(text) {
  return { status: "ok", content: [{ type: "text", text }], artifacts: [], sideEffects: [] };
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
