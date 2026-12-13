import {
  errorApplication,
  errorInvalidParams,
  errorMethodNotFound,
  failure,
  notification,
  success,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcRequest,
} from "./rpc.js";
import { initializeResult, protocolName, type InitializeResult } from "./protocol.js";

export type SessionMode = "plan" | "default" | "workspace-write" | "full";

export type RuntimeEvent = {
  type: string;
  sessionId: string;
  turnId: string;
  [key: string]: unknown;
};

export type ApprovalAnswer = {
  hash: string;
  decision: "allow_once" | "allow_session" | "deny";
};

export type TurnHooks = {
  onEvent: (event: RuntimeEvent) => void;
  approve: (request: {
    callId: string;
    name: string;
    hash: string;
    permission: string;
    path: string;
    summary: string;
    arguments?: Record<string, unknown>;
    canonical?: string;
  }) => Promise<ApprovalAnswer | undefined>;
  signal: { aborted: boolean };
};

export type TurnRequest = {
  sessionId: string;
  workspaceRoot: string;
  mode: SessionMode;
  home: string;
  task: string;
  turnId: string;
  budget?: { maxToolCalls?: number };
  script?: unknown[];
  env?: Record<string, string | undefined>;
  prior?: unknown[];
  resumedFrom?: number;
};

export type AppRuntime = {
  createSession(input: {
    workspaceRoot: string;
    mode: SessionMode;
    home: string;
    sessionId?: string;
    env?: Record<string, string | undefined>;
  }): Promise<{ sessionId: string; workspaceRoot: string; mode: SessionMode }>;
  loadSession(input: {
    sessionId: string;
    home: string;
  }): Promise<
    | {
        ok: true;
        sessionId: string;
        workspaceRoot: string;
        mode: SessionMode;
        afterSeq: number;
        events: Array<{ type: string; seq: number; turnId: string; payload: Record<string, unknown> }>;
        pendingApproval: null | {
          callId: string;
          name: string;
          hash: string;
          permission: string;
          path: string;
          summary: string;
          arguments?: Record<string, unknown>;
          canonical?: string;
          turnId: string;
          sessionId: string;
        };
        pendingUser: null | { callId: string; question: string; turnId: string; sessionId: string };
        task: string;
        budget?: { maxToolCalls?: number };
      }
    | { ok: false; text: string }
  >;
  runTurn(input: TurnRequest, hooks: TurnHooks): Promise<void>;
};

type PendingApproval = {
  request: {
    callId: string;
    name: string;
    hash: string;
    permission: string;
    path: string;
    summary: string;
    arguments?: Record<string, unknown>;
    canonical?: string;
  };
  resolve: (answer: ApprovalAnswer | undefined) => void;
};

type ActiveTurn = {
  turnId: string;
  task: string;
  budget?: { maxToolCalls?: number };
  signal: { aborted: boolean };
  running: Promise<void>;
  approval?: PendingApproval;
  user?: {
    callId: string;
    question: string;
    resolve: (answer: { callId: string; text: string } | undefined) => void;
  };
};

type SessionState = {
  sessionId: string;
  workspaceRoot: string;
  mode: SessionMode;
  turn?: ActiveTurn;
};

export type AppServerOptions = {
  runtime: AppRuntime;
  home: string;
  env?: Record<string, string | undefined>;
  script?: unknown[];
  serverVersion?: string;
};

export function createAppServer(options: AppServerOptions) {
  let initialized: InitializeResult | null = null;
  const sessions = new Map<string, SessionState>();
  const { runtime, home } = options;
  const env = options.env ?? {};

  return {
    async handle(message: JsonRpcRequest, emit: (message: JsonRpcMessage) => void): Promise<void> {
      const id = message.id;
      try {
        if (message.method === "initialize") {
          writeResult(emit, id, handleInitialize(message.params));
          return;
        }
        if (!initialized) {
          writeError(emit, id, errorApplication, "请先 initialize。");
          return;
        }
        if (message.method === "session.create") {
          writeResult(emit, id, await handleCreate(message.params));
          return;
        }
        if (message.method === "session.resume") {
          writeResult(emit, id, await handleResume(message.params, emit));
          return;
        }
        if (message.method === "turn.start") {
          writeResult(emit, id, await handleTurnStart(message.params, emit));
          return;
        }
        if (message.method === "turn.interrupt") {
          writeResult(emit, id, handleInterrupt(message.params));
          return;
        }
        if (message.method === "approval.respond") {
          writeResult(emit, id, await handleApprovalRespond(message.params, emit));
          return;
        }
        if (message.method === "user.respond") {
          writeResult(emit, id, handleUserRespond(message.params));
          return;
        }
        writeError(emit, id, errorMethodNotFound, `未知方法 ${message.method}`);
      } catch (error) {
        const text = error instanceof Error && error.message ? error.message : "内部错误";
        const code =
          error instanceof Error && typeof (error as Error & { code?: unknown }).code === "number"
            ? (error as Error & { code: number }).code
            : errorApplication;
        writeError(emit, id, code, text);
      }
    },
  };

  function handleInitialize(params: unknown): InitializeResult {
    const record = asRecord(params);
    if (textOf(record.protocol) !== protocolName) {
      throw paramsError("protocol 必须是 pub.rh.agent.rpc");
    }
    initialized = initializeResult(options.serverVersion);
    return initialized;
  }

  async function handleCreate(params: unknown) {
    const record = asRecord(params);
    const workspaceRoot = textOf(record.workspaceRoot);
    if (workspaceRoot === "") {
      throw paramsError("需要 workspaceRoot");
    }
    const mode = readMode(record.mode);
    const created = await runtime.createSession({
      workspaceRoot,
      mode,
      home,
      sessionId: optionalText(record.sessionId),
      env,
    });
    sessions.set(created.sessionId, {
      sessionId: created.sessionId,
      workspaceRoot: created.workspaceRoot,
      mode: created.mode,
    });
    return {
      sessionId: created.sessionId,
      workspaceRoot: created.workspaceRoot,
      mode: created.mode,
    };
  }

  async function handleResume(params: unknown, emit: (message: JsonRpcMessage) => void) {
    const record = asRecord(params);
    const sessionId = textOf(record.sessionId);
    if (sessionId === "") {
      throw paramsError("需要 sessionId");
    }
    const loaded = await runtime.loadSession({ sessionId, home });
    if (!loaded.ok) {
      throw appError(loaded.text);
    }
    const state: SessionState = {
      sessionId: loaded.sessionId,
      workspaceRoot: loaded.workspaceRoot,
      mode: loaded.mode,
    };
    sessions.set(sessionId, state);
    if (loaded.pendingApproval) {
      const pending = loaded.pendingApproval;
      emitNotification(emit, "approval.requested", {
        sessionId: pending.sessionId,
        turnId: pending.turnId,
        callId: pending.callId,
        name: pending.name,
        arguments: pending.arguments ?? {},
        canonical: pending.canonical ?? "",
        path: pending.path,
        permission: pending.permission,
        hash: pending.hash,
        summary: pending.summary,
      });
    } else if (loaded.pendingUser) {
      const pending = loaded.pendingUser;
      emitNotification(emit, "user.requested", {
        sessionId: pending.sessionId,
        turnId: pending.turnId,
        callId: pending.callId,
        question: pending.question,
      });
    }
    return {
      sessionId: loaded.sessionId,
      workspaceRoot: loaded.workspaceRoot,
      mode: loaded.mode,
      afterSeq: loaded.afterSeq,
      pending: loaded.pendingApproval
        ? { kind: "approval", ...loaded.pendingApproval }
        : loaded.pendingUser
          ? { kind: "user", ...loaded.pendingUser }
          : null,
    };
  }

  async function handleTurnStart(params: unknown, emit: (message: JsonRpcMessage) => void) {
    const record = asRecord(params);
    const sessionId = textOf(record.sessionId);
    const state = sessions.get(sessionId);
    if (!state) {
      throw appError("找不到会话。请先 session.create 或 session.resume。");
    }
    if (state.turn?.running) {
      throw appError("本会话已有进行中的回合。");
    }
    const input = asRecord(record.input);
    const task = textOf(input.text);
    if (task === "") {
      throw paramsError("需要 input.text");
    }
    const budget = readBudget(record.budget);
    const turnId = optionalText(record.turnId) ?? newId("trn_");
    const signal = { aborted: false };
    let settleApproval: ((answer: ApprovalAnswer | undefined) => void) | null = null;
    const turn: ActiveTurn = {
      turnId,
      task,
      budget,
      signal,
      running: Promise.resolve(),
    };
    state.turn = turn;
    const running = runtime.runTurn(
      {
        sessionId,
        workspaceRoot: state.workspaceRoot,
        mode: state.mode,
        home,
        task,
        turnId,
        budget,
        script: options.script,
        env,
      },
      {
        signal,
        onEvent: (event) => forwardEvent(emit, event),
        approve: (request) =>
          new Promise((resolve) => {
            settleApproval = resolve;
            if (state.turn) {
              state.turn.approval = { request, resolve };
            }
          }),
      },
    ).finally(() => {
      if (state.turn?.turnId === turnId) {
        state.turn = undefined;
      }
      settleApproval?.(undefined);
    });
    turn.running = running;
    void running.catch(() => {});
    return { status: "accepted", sessionId, turnId };
  }

  function handleInterrupt(params: unknown) {
    const record = asRecord(params);
    const sessionId = textOf(record.sessionId);
    const state = sessions.get(sessionId);
    if (!state?.turn) {
      throw appError("没有可中断的回合。");
    }
    const turnId = textOf(record.turnId);
    if (turnId !== "" && turnId !== state.turn.turnId) {
      throw appError("turnId 不匹配。");
    }
    state.turn.signal.aborted = true;
    if (state.turn.approval) {
      state.turn.approval.resolve(undefined);
      state.turn.approval = undefined;
    }
    return { sessionId, turnId: state.turn.turnId, status: "interrupting" };
  }

  async function handleApprovalRespond(params: unknown, emit: (message: JsonRpcMessage) => void) {
    const record = asRecord(params);
    const sessionId = textOf(record.sessionId);
    const callId = textOf(record.callId);
    const hash = textOf(record.hash);
    const decision = textOf(record.decision);
    if (sessionId === "" || callId === "" || hash === "" || !isDecision(decision)) {
      throw paramsError("approval.respond 参数不完整");
    }
    const state = sessions.get(sessionId);
    if (state?.turn?.approval && state.turn.approval.request.callId === callId) {
      if (state.turn.approval.request.hash !== hash) {
        throw appError("审批哈希不匹配。");
      }
      const answer = { hash, decision };
      state.turn.approval.resolve(answer);
      state.turn.approval = undefined;
      return {
        sessionId,
        turnId: textOf(record.turnId) || state.turn.turnId,
        callId,
        hash,
        decision,
        accepted: true,
      };
    }
    const loaded = await runtime.loadSession({ sessionId, home });
    if (!loaded.ok) {
      throw appError(loaded.text);
    }
    if (!loaded.pendingApproval || loaded.pendingApproval.callId !== callId || loaded.pendingApproval.hash !== hash) {
      throw appError("没有匹配的挂起审批。");
    }
    if (!state) {
      sessions.set(sessionId, {
        sessionId: loaded.sessionId,
        workspaceRoot: loaded.workspaceRoot,
        mode: loaded.mode,
      });
    }
    const active = sessions.get(sessionId)!;
    const turnId = loaded.pendingApproval.turnId;
    const signal = { aborted: false };
    const turn: ActiveTurn = {
      turnId,
      task: loaded.task,
      budget: loaded.budget,
      signal,
      running: Promise.resolve(),
    };
    active.turn = turn;
    const running = runtime
      .runTurn(
        {
          sessionId,
          workspaceRoot: loaded.workspaceRoot,
          mode: loaded.mode,
          home,
          task: loaded.task,
          turnId: newId("trn_"),
          budget: loaded.budget,
          script: options.script,
          env,
          prior: loaded.events,
          resumedFrom: loaded.afterSeq,
        },
        {
          signal,
          onEvent: (event) => forwardEvent(emit, event),
          approve: async (request) => {
            if (request.callId === callId && request.hash === hash) {
              return { hash, decision };
            }
            return new Promise((resolve) => {
              if (active.turn) {
                active.turn.approval = { request, resolve };
              }
            });
          },
        },
      )
      .finally(() => {
        if (active.turn?.turnId === turn.turnId) {
          active.turn = undefined;
        }
      });
    turn.running = running;
    void running.catch(() => {});
    return {
      sessionId,
      turnId,
      callId,
      hash,
      decision,
      accepted: true,
    };
  }

  function handleUserRespond(params: unknown) {
    const record = asRecord(params);
    const sessionId = textOf(record.sessionId);
    const callId = textOf(record.callId);
    const text = textOf(record.text);
    if (sessionId === "" || callId === "") {
      throw paramsError("user.respond 参数不完整");
    }
    const state = sessions.get(sessionId);
    if (state?.turn?.user && state.turn.user.callId === callId) {
      state.turn.user.resolve({ callId, text });
      state.turn.user = undefined;
      return {
        sessionId,
        turnId: textOf(record.turnId) || state.turn.turnId,
        callId,
        accepted: true,
      };
    }
    return {
      sessionId,
      turnId: textOf(record.turnId),
      callId,
      accepted: true,
    };
  }
}

function forwardEvent(emit: (message: JsonRpcMessage) => void, event: RuntimeEvent): void {
  if (event.type === "approval.responded") {
    return;
  }
  const { type, ...params } = event;
  emitNotification(emit, type, params);
}

function emitNotification(emit: (message: JsonRpcMessage) => void, method: string, params: unknown): void {
  emit(notification(method, params));
}

function writeResult(emit: (message: JsonRpcMessage) => void, id: JsonRpcId | undefined, result: unknown): void {
  if (id === undefined) {
    return;
  }
  emit(success(id, result));
}

function writeError(emit: (message: JsonRpcMessage) => void, id: JsonRpcId | undefined, code: number, message: string): void {
  emit(failure(id ?? null, code, message));
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function readMode(value: unknown): SessionMode {
  if (value === undefined || value === null || value === "") {
    return "plan";
  }
  if (value === "plan" || value === "default" || value === "workspace-write" || value === "full") {
    return value;
  }
  throw paramsError("模式必须是 plan、default、workspace-write 或 full。");
}

function readBudget(value: unknown): { maxToolCalls?: number } | undefined {
  const record = asRecord(value);
  if (record.maxToolCalls === undefined) {
    return Object.keys(record).length === 0 ? undefined : {};
  }
  if (typeof record.maxToolCalls !== "number" || !Number.isInteger(record.maxToolCalls) || record.maxToolCalls < 1) {
    throw paramsError("budget.maxToolCalls 必须是正整数。");
  }
  return { maxToolCalls: record.maxToolCalls };
}

function isDecision(value: string): value is ApprovalAnswer["decision"] {
  return value === "allow_once" || value === "allow_session" || value === "deny";
}

function paramsError(message: string): Error {
  const error = new Error(message);
  (error as Error & { code: number }).code = errorInvalidParams;
  return error;
}

function appError(message: string): Error {
  const error = new Error(message);
  (error as Error & { code: number }).code = errorApplication;
  return error;
}

function newId(prefix: string): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let body = Date.now().toString(36);
  for (let count = 0; count < 6; count += 1) {
    body += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `${prefix}${body}`;
}
