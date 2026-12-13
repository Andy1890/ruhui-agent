import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadSchema, validateConfig } from "./validate-config.mjs";

const schemaPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../schema/config.schema.json",
);
const schema = loadSchema(schemaPath);

const valid = {
  model: {
    provider: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "fake",
    apiKeyEnv: "RUHUI_API_KEY",
  },
  mode: "workspace-write",
  sandbox: {
    backend: "path-jail",
    network: false,
  },
};

test("四种模式都通过配置校验", () => {
  assert.deepEqual(validateConfig(schema, valid), []);
  for (const mode of ["plan", "default", "workspace-write", "full"]) {
    assert.deepEqual(validateConfig(schema, { ...valid, mode }), []);
  }
});

test("未知模式被拒绝", () => {
  const errors = validateConfig(schema, { ...valid, mode: "auto" });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /mode/);
});

test("未知字段被拒绝", () => {
  const errors = validateConfig(schema, { ...valid, allowOutsideWorkspace: true });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /allowOutsideWorkspace/);
});

test("MCP 服务器可以写 stdio 或 http，权限不能写成 write", () => {
  assert.deepEqual(validateConfig(schema, {
    ...valid,
    mcpServers: {
      docs: { transport: "stdio", command: "node", args: ["fixture.mjs"], required: false, permissions: ["read"] },
    },
  }), []);
  assert.deepEqual(validateConfig(schema, {
    ...valid,
    mcpServers: { docs: { transport: "http", url: "http://127.0.0.1:9/mcp", required: true } },
  }), []);
  const widened = validateConfig(schema, {
    ...valid,
    mcpServers: { docs: { transport: "stdio", command: "node", permissions: ["write"] } },
  });
  assert.equal(widened.length, 1);
  assert.match(widened[0], /permissions/);
  const sse = validateConfig(schema, {
    ...valid,
    mcpServers: { docs: { transport: "sse", command: "node" } },
  });
  assert.equal(sse.length, 1);
  assert.match(sse[0], /transport/);
});

test("工具桥阈值只能是正整数，百分比不能超过 100", () => {
  assert.deepEqual(validateConfig(schema, {
    ...valid,
    tools: { bridge: { maxCount: 40, maxSchemaPercent: 10 } },
  }), []);
  const zero = validateConfig(schema, { ...valid, tools: { bridge: { maxCount: 0 } } });
  assert.equal(zero.length, 1);
  assert.match(zero[0], /maxCount/);
  const wide = validateConfig(schema, { ...valid, tools: { bridge: { maxSchemaPercent: 101 } } });
  assert.equal(wide.length, 1);
  assert.match(wide[0], /maxSchemaPercent/);
});

test("apiKeyEnv 不能写成路径", () => {
  const errors = validateConfig(schema, {
    ...valid,
    model: { ...valid.model, apiKeyEnv: "../secrets.env" },
  });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /apiKeyEnv/);
});

test("沙箱后端允许 auto、path-jail、bubblewrap、landlock，拒绝 seatbelt 与 container", () => {
  for (const backend of ["auto", "path-jail", "bubblewrap", "landlock"]) {
    assert.deepEqual(validateConfig(schema, { ...valid, sandbox: { backend, network: false } }), []);
  }
  for (const backend of ["seatbelt", "container", "docker"]) {
    const errors = validateConfig(schema, { ...valid, sandbox: { backend, network: false } });
    assert.equal(errors.length, 1, backend);
    assert.match(errors[0], /backend/);
  }
});
