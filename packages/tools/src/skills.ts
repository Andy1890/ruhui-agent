import type { ToolResult } from "pub.rh.agent.core";
import type { RegisteredTool } from "./registry.js";
import type { ToolHandler } from "./runtime.js";

const skillNamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const skillWhens = ["always", "model", "manual"] as const;

export const proposeSkillTool: RegisteredTool = {
  name: "propose_skill",
  description: "提议一个新技能。只写入临时提议并询问，接受之前不写入技能目录。",
  permissions: ["approval"],
  concurrency: "serial",
  aliases: [],
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "技能名称" },
      description: { type: "string", description: "技能做什么" },
      when: { type: "string", enum: skillWhens, description: "always、model 或 manual" },
      body: { type: "string", description: "技能正文" },
    },
    required: ["name", "description", "when", "body"],
    additionalProperties: false,
  },
};

export function createSkillHandlers(input: {
  writeProposal: (name: string, text: string) => void;
}): Partial<Record<string, ToolHandler>> {
  return {
    propose_skill: (call) => proposeSkill(input.writeProposal, call.arguments),
  };
}

export function interpretSkillAnswer(answer: string | undefined): "accept" | "decline" | "pending" {
  if (answer === undefined) {
    return "pending";
  }
  const text = answer.trim();
  if (text === "") {
    return "pending";
  }
  if (text === "接受" || text.toLowerCase() === "yes" || text.toLowerCase() === "y") {
    return "accept";
  }
  if (text === "拒绝" || text.toLowerCase() === "no" || text.toLowerCase() === "n") {
    return "decline";
  }
  return "pending";
}

export function isSkillName(name: string): boolean {
  return skillNamePattern.test(name);
}

export function renderSkillFile(input: { name: string; description: string; when: string; body: string }): string {
  return `---\nname: ${input.name}\ndescription: ${input.description}\nwhen: ${input.when}\n---\n${input.body}`;
}

function proposeSkill(writeProposal: (name: string, text: string) => void, args: Record<string, unknown>): ToolResult {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  const description = typeof args.description === "string" ? args.description.trim() : "";
  const when = typeof args.when === "string" ? args.when.trim() : "";
  const body = typeof args.body === "string" ? args.body : "";
  if (!isSkillName(name) || description === "" || description.includes("\n") || !skillWhens.includes(when as (typeof skillWhens)[number]) || body.trim() === "") {
    return failure("技能提议不完整。技能目录未被写入。");
  }
  const question = `是否接受技能 ${name} 并写入技能目录？没有回答时只保留提议。`;
  try {
    writeProposal(name, renderSkillFile({ name, description, when, body }));
  } catch {
    return failure("提议没有写入。技能目录未被写入。");
  }
  return {
    status: "needs_approval",
    content: [{ type: "text", text: question }],
    artifacts: [],
    sideEffects: [],
    correctiveHint: "等待使用者回答。技能目录未被写入。",
  };
}

function failure(hint: string): ToolResult {
  return { status: "error", content: [{ type: "text", text: hint }], artifacts: [], sideEffects: [], correctiveHint: hint };
}
