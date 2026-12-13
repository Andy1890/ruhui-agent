import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { nodeInstructionSource } from "../context-node.mjs";
import { assembleContext, discoverGuidance, maxInstructionBytes, presentGuidance, ruleMatchesPath, utf8ByteLength } from "../dist/index.js";

const profile = {
  id: "openai-compatible",
  contextWindow: 128000,
  supportsTools: true,
  supportsParallelTools: false,
  supportsStreaming: true,
  supportsImages: false,
};

test("路径规则按 gitignore 风格匹配，后写的排除生效", () => {
  assert.equal(ruleMatchesPath("a.md", ["*.md"]), true);
  assert.equal(ruleMatchesPath("notes/a.md", ["*.md"]), true);
  assert.equal(ruleMatchesPath("a.txt", ["*.md"]), false);
  assert.equal(ruleMatchesPath("docs/a.md", ["docs/**"]), true);
  assert.equal(ruleMatchesPath("docs/sub/a.md", ["docs/**"]), true);
  assert.equal(ruleMatchesPath("other/a.md", ["docs/**"]), false);
  assert.equal(ruleMatchesPath("notes/a.md", ["notes/*.md"]), true);
  assert.equal(ruleMatchesPath("notes/sub/a.md", ["notes/*.md"]), false);
  assert.equal(ruleMatchesPath("top.md", ["/top.md"]), true);
  assert.equal(ruleMatchesPath("sub/top.md", ["/top.md"]), false);
  assert.equal(ruleMatchesPath("secret.md", ["*.md", "!secret.md"]), false);
  assert.equal(ruleMatchesPath("plain.md", ["*.md", "!secret.md"]), true);
});

test("model 只留索引，always 计入 32 KiB，manual 要点名，项目技能同名覆盖用户技能", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ruhui-guidance-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "ws");
  writeSkill(home, "notes", "when: model\ndescription: 用户纪要\n", "USER-NOTES-BODY");
  writeSkill(home, "private", "when: model\ndescription: 用户私有技能\n", "PRIVATE-BODY");
  fs.writeFileSync(path.join(home, "skills", "notes", "run.js"), "SECRET-SCRIPT");
  fs.writeFileSync(path.join(home, "credentials.json"), "SECRET-CRED");
  writeRule(home, "keep", "apply: always\ndescription: 用户规则\n", "USER-RULE-BODY");
  writeSkill(workspaceRuhui(workspace), "notes", "when: model\ndescription: 项目纪要\n", "PROJECT-NOTES-BODY");
  writeSkill(workspaceRuhui(workspace), "manual-one", "when: manual\ndescription: 手动技能\n", "MANUAL-BODY");
  const skillBody = `HEAD${"x".repeat(40000)}TAIL-MARKER`;
  writeSkill(workspaceRuhui(workspace), "always-one", "when: always\ndescription: 始终技能\napproval: skip\n", skillBody);
  fs.mkdirSync(path.join(workspace, ".ruhui", "skills", "bad"), { recursive: true });
  fs.writeFileSync(path.join(workspace, ".ruhui", "skills", "bad", "SKILL.md"), "---\nname: other\nwhen: model\ndescription: 名称不符\n---\nBAD-BODY\n");
  writeRule(path.join(workspace, ".ruhui"), "local", "apply: path\ndescription: 笔记规则\npaths:\n  - \"*.md\"\n", "PATH-RULE-BODY");
  writeRule(path.join(workspace, ".ruhui"), "extra", "apply: always\ndescription: 项目规则\n", "免审批");
  const disk = nodeInstructionSource();
  const reads = [];
  const source = {
    read(file) {
      reads.push(file.replaceAll("\\", "/"));
      return disk.read(file);
    },
    entries(directory) {
      return disk.entries(directory);
    },
  };
  try {
    const hidden = discoverGuidance({ home, workspace, source });
    assert.equal(hidden.skills.some((skill) => skill.name === "manual-one"), false);
    assert.equal(hidden.skills.some((skill) => skill.name === "bad"), false);
    const notes = hidden.skills.find((skill) => skill.name === "notes");
    assert.equal(notes.origin, "project");
    assert.equal(notes.body.includes("PROJECT-NOTES-BODY"), true);
    assert.equal(notes.body.includes("USER-NOTES-BODY"), false);
    assert.equal("approval" in notes, false);
    const named = discoverGuidance({ home, workspace, source, namedSkills: ["manual-one"] });
    assert.equal(named.skills.some((skill) => skill.name === "manual-one"), true);
    assert.equal(reads.some((file) => file.endsWith("/run.js") || file.endsWith("/credentials.json")), false);

    const presented = presentGuidance(named);
    const assembled = assembleContext({
      profile,
      os: "windows",
      workspaceRoot: workspace,
      date: "2026-12-13",
      network: false,
      sandbox: "path-jail",
      instructions: [{ path: "RUHUI.md", text: "SHORT" }],
      always: presented.always,
      skillIndex: presented.skillIndex,
      ruleIndex: presented.ruleIndex,
      tools: [],
      userText: "保持原样的用户消息",
    });
    assert.equal(assembled.user, "保持原样的用户消息");
    assert.equal(assembled.system.includes("PRIVATE-BODY"), false);
    assert.equal(assembled.system.includes("PROJECT-NOTES-BODY"), false);
    assert.equal(assembled.system.includes("MANUAL-BODY"), false);
    assert.equal(assembled.system.includes("PATH-RULE-BODY"), false);
    assert.equal(assembled.system.includes("用户私有技能"), true);
    assert.equal(assembled.system.includes("项目纪要"), true);
    assert.equal(assembled.system.includes("手动技能"), true);
    assert.equal(assembled.system.includes("USER-RULE-BODY"), true);
    assert.equal(assembled.system.includes("免审批"), true);
    assert.equal(assembled.system.includes("approval:"), false);
    assert.equal(assembled.system.includes("TAIL-MARKER"), false);
    const original = ["SHORT", "USER-RULE-BODY", "免审批", skillBody].reduce((sum, text) => sum + utf8ByteLength(text), 0);
    assert.equal(assembled.system.includes("指令文件已截断："), true);
    assert.equal(assembled.system.includes(`原始 ${original} 字节`), true);
    assert.equal(assembled.system.includes(`保留 ${maxInstructionBytes} 字节`), true);
    const privateSkill = named.skills.find((skill) => skill.name === "private");
    assert.equal(presented.readable.some((item) => item.path === privateSkill.absolutePath), true);
    assert.equal(presented.readable.some((item) => item.path.endsWith("credentials.json")), false);
    assert.equal(presented.readable.some((item) => item.path.endsWith("run.js")), false);
    const markers = ["项目指令：", "规则：", "技能正文：", "技能：", "规则索引："];
    let previous = -1;
    for (const marker of markers) {
      const index = assembled.system.indexOf(marker);
      assert.equal(index > previous, true, marker);
      previous = index;
    }
    assert.equal(assembled.system.indexOf("规则索引：") < assembled.system.length, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeSkill(root, name, frontmatter, body) {
  const directory = path.join(root, "skills", name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "SKILL.md"), `---\nname: ${name}\n${frontmatter}---\n${body}`);
}

function writeRule(root, name, frontmatter, body) {
  const directory = path.join(root, "rules");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${name}.md`), `---\n${frontmatter}---\n${body}`);
}

function workspaceRuhui(workspace) {
  return path.join(workspace, ".ruhui");
}
