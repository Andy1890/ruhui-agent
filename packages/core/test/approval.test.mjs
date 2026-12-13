import assert from "node:assert/strict";
import test from "node:test";
import { approvalHash } from "../approval-node.mjs";
import { parseRolloutEvent } from "../dist/index.js";

const summary = {
  path: "summary.md",
  content: "# 笔记摘要\n\n- 发布日期：2026-12-01\n- 负责人：周宁\n- 预算上限：2 万元，不包含差旅。\n",
};

test("参数哈希覆盖工具名和规范化参数", () => {
  assert.equal(
    approvalHash("write_file", summary),
    "8a6cc3668846d88c8c2d70d22341883bd64f9e896e68e4bdea62a6381131a707",
  );
  assert.equal(
    approvalHash("execute_command", { args: ["node", "--version"] }),
    "234243e15ec12125ab59fac715f8e5bae1890f409b7d4409a78ac21b407a678f",
  );
  assert.notEqual(approvalHash("write_file", { ...summary, content: `${summary.content}\n` }), approvalHash("write_file", summary));
});

test("审批事件可以读回，错误哈希不能冒充回复", () => {
  const hash = approvalHash("write_file", summary);
  const requested = parseRolloutEvent({
    schemaVersion: 1,
    seq: 2,
    time: "2026-11-08T04:00:00.000Z",
    sessionId: "ses_note_approval",
    turnId: "trn_note_approval",
    type: "approval.requested",
    payload: {
      callId: "call_write",
      name: "write_file",
      arguments: summary,
      canonical: "{\"content\":\"x\",\"path\":\"summary.md\"}",
      path: "summary.md",
      permission: "write",
      hash,
      summary: "写入 summary.md",
    },
  });
  assert.equal(requested.ok, true);
  const responded = parseRolloutEvent({
    schemaVersion: 1,
    seq: 3,
    time: "2026-11-08T04:00:01.000Z",
    sessionId: "ses_note_approval",
    turnId: "trn_note_approval",
    type: "approval.responded",
    payload: { callId: "call_write", name: "write_file", hash, decision: "allow_once" },
  });
  assert.equal(responded.ok, true);
  const mismatched = parseRolloutEvent({
    schemaVersion: 1,
    seq: 3,
    time: "2026-11-08T04:00:01.000Z",
    sessionId: "ses_note_approval",
    turnId: "trn_note_approval",
    type: "approval.responded",
    payload: { callId: "call_write", name: "write_file", hash: "abc", decision: "allow_once" },
  });
  assert.equal(mismatched.ok, false);
});
