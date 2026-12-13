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

test("apiKeyEnv 不能写成路径", () => {
  const errors = validateConfig(schema, {
    ...valid,
    model: { ...valid.model, apiKeyEnv: "../secrets.env" },
  });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /apiKeyEnv/);
});
