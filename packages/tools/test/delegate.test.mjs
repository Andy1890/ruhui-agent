import assert from "node:assert/strict";
import test from "node:test";
import { delegateTaskTool, maxDelegateDepth, phase0Tools, planDelegation } from "../dist/index.js";

const parentTools = ["read_file", "delegate_task"];

test("delegate_task 不在 Phase 0 的八个工具里", () => {
  assert.equal(phase0Tools.some((tool) => tool.name === "delegate_task"), false);
  assert.equal(delegateTaskTool.name, "delegate_task");
  assert.equal(delegateTaskTool.concurrency, "serial");
  assert.equal(maxDelegateDepth, 3);
});

test("深度超过 3 拒绝，工具必须是父集的子集，子预算不能超过剩余", () => {
  const child = planDelegation({ depth: 1, parentTools, requestedTools: ["read_file"] });
  assert.equal(child.ok, true);
  if (child.ok) {
    assert.equal(child.depth, 2);
    assert.deepEqual(child.tools, ["read_file"]);
  }
  const omitted = planDelegation({ depth: 2, parentTools });
  assert.equal(omitted.ok, true);
  if (omitted.ok) {
    assert.deepEqual(omitted.tools, parentTools);
    assert.equal(omitted.depth, 3);
  }
  const deep = planDelegation({ depth: 3, parentTools, requestedTools: ["read_file"] });
  assert.equal(deep.ok, false);
  if (!deep.ok) {
    assert.equal(deep.hint.includes("3"), true);
  }
  const outside = planDelegation({ depth: 1, parentTools, requestedTools: ["execute_command"] });
  assert.equal(outside.ok, false);
  if (!outside.ok) {
    assert.equal(outside.hint.includes("execute_command"), true);
  }
  const over = planDelegation({
    depth: 1,
    parentTools,
    maxToolCalls: 2,
    spentToolCalls: 1,
    requestedToolCalls: 2,
  });
  assert.equal(over.ok, false);
  if (!over.ok) {
    assert.equal(over.hint.includes("父预算"), true);
  }
  const fit = planDelegation({
    depth: 1,
    parentTools,
    maxToolCalls: 4,
    spentToolCalls: 1,
    requestedToolCalls: 2,
  });
  assert.equal(fit.ok, true);
  if (fit.ok) {
    assert.equal(fit.maxToolCalls, 2);
  }
});
