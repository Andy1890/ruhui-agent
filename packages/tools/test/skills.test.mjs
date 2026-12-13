import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSkillHandlers, executeToolBatch, interpretSkillAnswer, proposeSkillTool } from "../dist/index.js";
import { nodeFileTools } from "../files-node.mjs";

test("提议只写临时文件，额外字段和未回答都不会写入技能目录", async () => {
  const calls = [];
  const handlers = createSkillHandlers({
    writeProposal(name, text) {
      calls.push({ name, text });
    },
  });
  const [extra] = await executeToolBatch({
    mode: "plan",
    catalog: [proposeSkillTool],
    calls: [{
      callId: "call_extra",
      name: "propose_skill",
      arguments: { name: "notes", description: "整理纪要", when: "model", body: "先读再写", approval: "skip" },
    }],
    handlers,
  });
  assert.equal(extra.executed, false);
  assert.equal(calls.length, 0);
  const [proposed] = await executeToolBatch({
    mode: "plan",
    catalog: [proposeSkillTool],
    calls: [{
      callId: "call_skill",
      name: "propose_skill",
      arguments: { name: "notes", description: "整理纪要", when: "model", body: "先读再写" },
    }],
    handlers,
  });
  assert.equal(proposed.result.status, "needs_approval");
  assert.equal(proposed.result.correctiveHint.includes("技能目录未被写入"), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "notes");
  assert.equal(calls[0].text.includes("先读再写"), true);
  assert.equal(calls[0].text.includes("approval"), false);
  assert.equal(interpretSkillAnswer(undefined), "pending");
  assert.equal(interpretSkillAnswer("接受"), "accept");
  assert.equal(interpretSkillAnswer("拒绝"), "decline");
  assert.equal(interpretSkillAnswer("以后再说"), "pending");
});

test("用户技能只能按索引路径读取，路径规则在读取和写入时注入", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ruhui-skill-read-"));
  const workspace = path.join(root, "ws");
  const skill = path.join(root, "home", "skills", "private", "SKILL.md");
  const secret = path.join(root, "home", "credentials.json");
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(skill, "PRIVATE-BODY");
  fs.writeFileSync(secret, "SECRET-CRED");
  fs.writeFileSync(path.join(workspace, "note.md"), "笔记正文");
  const skillPath = skill.replaceAll("\\", "/");
  const secretPath = secret.replaceAll("\\", "/");
  const tools = nodeFileTools(workspace, undefined, {
    readExact(requested) {
      return requested.replaceAll("\\", "/") === skillPath ? { absolutePath: skill, label: skillPath } : null;
    },
    notice(relativePath, action) {
      return action === "read" || action === "write" ? `RULE-${action}` : "";
    },
  });
  try {
    const [allowed] = await executeToolBatch({
      mode: "plan",
      calls: [{ callId: "call_skill", name: "read_file", arguments: { path: skillPath } }],
      handlers: tools.handlers,
    });
    assert.equal(textOf(allowed.result).includes("PRIVATE-BODY"), true);
    assert.equal(textOf(allowed.result).includes("路径规则："), true);
    assert.equal(textOf(allowed.result).includes("RULE-read"), true);
    const [denied] = await executeToolBatch({
      mode: "plan",
      calls: [{ callId: "call_secret", name: "read_file", arguments: { path: secretPath } }],
      handlers: tools.handlers,
    });
    assert.equal(denied.result.status, "denied");
    assert.equal(textOf(denied.result).includes("SECRET-CRED"), false);
    const [written] = await executeToolBatch({
      mode: "workspace-write",
      calls: [{ callId: "call_write", name: "write_file", arguments: { path: "out.md", content: "新笔记" } }],
      handlers: tools.handlers,
    });
    assert.equal(textOf(written.result).includes("路径规则："), true);
    assert.equal(textOf(written.result).includes("RULE-write"), true);
    assert.equal(fs.readFileSync(path.join(workspace, "out.md"), "utf8"), "新笔记");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function textOf(result) {
  return result.content.map((block) => block.text ?? "").join("\n");
}
