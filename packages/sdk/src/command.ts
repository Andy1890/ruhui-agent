export const runtimeVersion = "0.0.1";

export const fullModeNote = "full 不关闭路径监禁，也不关闭危险命令拒绝。";

export const usageText = [
  "用法：",
  "ruhui run [--mode plan|default|workspace-write|full] [--max-tool-calls N] [--skill 名称] \"<任务>\"",
  "ruhui resume <sessionId>",
  "ruhui serve",
  "ruhui doctor",
  "",
  "省略 --mode 时使用 plan。标准输出不是终端时也不会改成 full。",
  fullModeNote,
  "交互终端用 y、n 或 session 回答。没有回答或其他输入时停在 waiting_approval，退出码 3，不执行。",
  "ruhui serve 在标准输入输出上运行 pub.rh.agent.rpc。",
].join("\n");

const sessionIdPattern = /^ses_[A-Za-z0-9_]+$/;
const sessionModes = ["plan", "default", "workspace-write", "full"] as const;
const modeRank: Record<SessionMode, number> = { plan: 0, default: 1, "workspace-write": 2, full: 3 };
const modeText = "模式必须是 plan、default、workspace-write 或 full。";

export type SessionMode = (typeof sessionModes)[number];

export type CliCommand =
  | { kind: "usage"; exitCode: 2; text: string }
  | { kind: "doctor"; mode?: SessionMode }
  | { kind: "run"; mode?: SessionMode; task: string; sessionId?: string; maxToolCalls?: number; skills: string[] }
  | { kind: "resume"; sessionId: string }
  | { kind: "serve" };

export type ShownTool = {
  name: string;
  arguments: Record<string, unknown>;
  status: string;
  text: string;
};

export function parseCommand(argv: readonly string[]): CliCommand {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    return usage();
  }
  const [command, ...rest] = argv;
  if (command === "doctor") {
    return parseDoctor(rest);
  }
  if (command === "run") {
    return parseRun(rest);
  }
  if (command === "resume") {
    return parseResume(rest);
  }
  if (command === "serve") {
    return parseServe(rest);
  }
  return usage();
}

export function resolveMode(input: {
  cli?: string;
  user?: string;
  project?: string;
}): { ok: true; mode: SessionMode } | { ok: false; text: string } {
  const cli = readMode(input.cli);
  if (!cli.ok) {
    return cli;
  }
  const user = readMode(input.user);
  if (!user.ok) {
    return user;
  }
  const project = readMode(input.project);
  if (!project.ok) {
    return project;
  }
  if (cli.mode) {
    return { ok: true, mode: cli.mode };
  }
  let mode: SessionMode = user.mode ?? "plan";
  if (project.mode && modeRank[project.mode] < modeRank[mode]) {
    mode = project.mode;
  }
  return { ok: true, mode };
}

export function renderDoctor(input: { version: string; workspaceRoot: string; mode: string; sandbox: string }): string {
  return [`版本 ${input.version}`, `工作区 ${input.workspaceRoot}`, `模式 ${input.mode}`, `沙箱 ${input.sandbox}`, fullModeNote].join("\n");
}

export function renderRunHeader(input: {
  sessionId: string;
  workspaceRoot: string;
  mode: string;
  sandbox: string;
  resumedFrom?: number;
}): string {
  if (input.resumedFrom !== undefined) {
    return `已恢复会话 ${input.sessionId}，从 seq=${input.resumedFrom} 继续。`;
  }
  return [`会话 ${input.sessionId}`, `工作区 ${input.workspaceRoot}`, `模式 ${input.mode}`, `沙箱 ${input.sandbox}`].join("\n");
}

export function renderRunClosing(sessionId: string, text: string, stop: string): string {
  return stop === "interrupted" ? `已中断。会话 ${sessionId} 可恢复。` : text;
}

export function renderApprovalPrompt(input: {
  name: string;
  arguments?: Record<string, unknown>;
  permission: string;
  hash: string;
  summary: string;
}): string {
  const args = formatArgs(input.name, input.arguments ?? {});
  const head = args === "" ? input.name : `${input.name} ${args}`;
  return [`需要审批 ${head}`, `  权限 ${input.permission}`, `  哈希 ${input.hash}`, `  摘要 ${input.summary}`, "请回答 y、n 或 session。"].join("\n");
}

export function renderRun(input: {
  sessionId: string;
  workspaceRoot: string;
  mode: string;
  sandbox: string;
  tools: readonly ShownTool[];
  text: string;
  stop: string;
  resumedFrom?: number;
}): string {
  const text = renderRunClosing(input.sessionId, input.text, input.stop);
  return [renderRunHeader(input), ...input.tools.map(renderShownTool), text].filter((part) => part !== "").join("\n\n");
}

export function completedWriteKeys(events: readonly { type: string; payload: unknown }[]): string[] {
  const keys: string[] = [];
  for (const event of events) {
    if (event.type !== "tool.finished" || event.payload === null || typeof event.payload !== "object") {
      continue;
    }
    const payload = event.payload as { name?: unknown; result?: { status?: unknown; sideEffects?: unknown } };
    if (typeof payload.name !== "string" || payload.result?.status !== "ok" || !Array.isArray(payload.result.sideEffects)) {
      continue;
    }
    for (const effect of payload.result.sideEffects) {
      if (effect !== null && typeof effect === "object" && (effect as { kind?: unknown }).kind === "write") {
        const target = (effect as { target?: unknown }).target;
        if (typeof target === "string" && target !== "") {
          keys.push(`${payload.name}\n${normalizeTarget(target)}`);
        }
      }
    }
  }
  return keys;
}

export function skippedWriteResult(name: string, target: string): {
  status: "ok";
  content: [{ type: "text"; text: string }];
  artifacts: [];
  sideEffects: [];
} {
  return {
    status: "ok",
    content: [{ type: "text", text: `已跳过已完成的 ${name} path=${target}。` }],
    artifacts: [],
    sideEffects: [],
  };
}

export function writeTarget(args: Record<string, unknown>): string {
  return typeof args.path === "string" ? normalizeTarget(args.path) : "";
}

export function renderShownTool(tool: ShownTool): string {
  if (tool.status === "error" && tool.name === "write_file" && tool.text.includes("缺少 content")) {
    return "write_file 失败：缺少字段 content。文件未被写入。";
  }
  if (tool.text.startsWith("已跳过已完成的")) {
    return tool.text;
  }
  const args = formatArgs(tool.name, tool.arguments);
  const head = args === "" ? tool.name : `${tool.name} ${args}`;
  return `${head}\n  ${tool.status}  ${shortDetail(tool)}`;
}

function formatArgs(name: string, args: Record<string, unknown>): string {
  if (Array.isArray(args.args)) {
    return `args=${JSON.stringify(args.args)}`;
  }
  if (typeof args.path === "string" && args.path !== "") {
    return `path=${args.path}`;
  }
  if (name === "list_dir") {
    return "path=.";
  }
  return "";
}

function shortDetail(tool: ShownTool): string {
  if (tool.name === "list_dir" && tool.status === "ok") {
    if (tool.text === "（空目录）" || tool.text === "") {
      return "0 个条目";
    }
    const count = tool.text.split("\n").filter((line) => line !== "").length;
    return `${count} 个条目`;
  }
  if (tool.name === "read_file" && tool.status === "ok") {
    return "已读取";
  }
  const line = tool.text.split("\n").find((item) => item !== "");
  return line ?? tool.status;
}

function normalizeTarget(target: string): string {
  const text = target.replaceAll("\\", "/").replace(/^\.\//, "");
  return text === "" ? "." : text;
}

function parseDoctor(argv: readonly string[]): CliCommand {
  const read = readOptions(argv, { mode: true, budget: false, session: false });
  if (!read.ok) {
    return usage(read.text);
  }
  if (read.positionals.length > 0) {
    return usage();
  }
  return { kind: "doctor", mode: read.mode };
}

function parseRun(argv: readonly string[]): CliCommand {
  const read = readOptions(argv, { mode: true, budget: true, session: true, skill: true });
  if (!read.ok) {
    return usage(read.text);
  }
  if (read.positionals.length !== 1 || read.positionals[0].trim() === "") {
    return usage();
  }
  return {
    kind: "run",
    mode: read.mode,
    task: read.positionals[0],
    sessionId: read.session,
    maxToolCalls: read.maxToolCalls,
    skills: read.skills,
  };
}

function parseResume(argv: readonly string[]): CliCommand {
  const read = readOptions(argv, { mode: false, budget: false, session: false });
  if (!read.ok) {
    return usage(read.text);
  }
  if (read.positionals.length !== 1 || !sessionIdPattern.test(read.positionals[0])) {
    return usage(read.positionals.length === 1 ? "会话标识必须是 ses_ 加字母、数字或下划线。" : undefined);
  }
  return { kind: "resume", sessionId: read.positionals[0] };
}

function parseServe(argv: readonly string[]): CliCommand {
  const read = readOptions(argv, { mode: false, budget: false, session: false });
  if (!read.ok || read.positionals.length > 0) {
    return usage(read.ok ? undefined : read.text);
  }
  return { kind: "serve" };
}

function readOptions(argv: readonly string[], allow: { mode: boolean; budget: boolean; session: boolean; skill?: boolean }):
  | { ok: true; positionals: string[]; mode?: SessionMode; maxToolCalls?: number; session?: string; skills: string[] }
  | { ok: false; text?: string } {
  const positionals: string[] = [];
  let mode: SessionMode | undefined;
  let maxToolCalls: number | undefined;
  let session: string | undefined;
  const skills: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const body = token.slice(2);
    const eq = body.indexOf("=");
    const name = eq === -1 ? body : body.slice(0, eq);
    let value = eq === -1 ? argv[index + 1] : body.slice(eq + 1);
    if (eq === -1) {
      index += 1;
    }
    if (value === undefined || value === "" || value.startsWith("--")) {
      return { ok: false };
    }
    if (name === "mode" && allow.mode) {
      const selected = readMode(value);
      if (!selected.ok || !selected.mode) {
        return { ok: false, text: modeText };
      }
      mode = selected.mode;
      continue;
    }
    if (name === "max-tool-calls" && allow.budget) {
      if (!/^[1-9]\d*$/.test(value)) {
        return { ok: false, text: "--max-tool-calls 必须是正整数。" };
      }
      maxToolCalls = Number(value);
      continue;
    }
    if (name === "session" && allow.session) {
      if (!sessionIdPattern.test(value)) {
        return { ok: false, text: "会话标识必须是 ses_ 加字母、数字或下划线。" };
      }
      session = value;
      continue;
    }
    if (name === "skill" && allow.skill) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value)) {
        return { ok: false, text: "技能名称必须是字母、数字、下划线或连字符。" };
      }
      skills.push(value);
      continue;
    }
    return { ok: false };
  }
  return { ok: true, positionals, mode, maxToolCalls, session, skills };
}

function readMode(value: string | undefined): { ok: true; mode?: SessionMode } | { ok: false; text: string } {
  if (value === undefined) {
    return { ok: true };
  }
  if ((sessionModes as readonly string[]).includes(value)) {
    return { ok: true, mode: value as SessionMode };
  }
  return { ok: false, text: modeText };
}

function usage(lead?: string): CliCommand {
  const text = lead ? `${lead}\n${usageText}` : usageText;
  return { kind: "usage", exitCode: 2, text };
}
