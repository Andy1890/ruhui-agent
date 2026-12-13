import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSession } from "pub.rh.agent.core";
import { nodeProcessAlive, nodeSessionFiles } from "pub.rh.agent.core/rollout-node";
import { openRollout } from "pub.rh.agent.core";
import { Agent } from "./agent-node.mjs";
import { runtimeVersion } from "./dist/index.js";

export function createAgentRuntime() {
  return {
    async createSession(input) {
      const home = path.resolve(input.home);
      const workspaceRoot = path.resolve(input.workspaceRoot);
      const sessionId = input.sessionId ?? newId("ses_");
      const created = createSession({
        id: sessionId,
        workspaceRoot,
        createdAt: new Date().toISOString(),
        runtimeVersion,
      });
      if (!created.ok) {
        throw new Error("无法创建会话。");
      }
      const files = nodeSessionFiles(path.join(home, "sessions", sessionId));
      files.write("meta.json", `${JSON.stringify({ ...created.value, mode: input.mode })}\n`);
      return { sessionId, workspaceRoot, mode: input.mode };
    },

    async loadSession(input) {
      const home = path.resolve(input.home);
      const files = nodeSessionFiles(path.join(home, "sessions", input.sessionId));
      const raw = files.read("meta.json");
      if (raw === null) {
        return { ok: false, text: "找不到会话。" };
      }
      let meta;
      try {
        meta = JSON.parse(raw);
      } catch {
        return { ok: false, text: "会话无法读取。" };
      }
      if (!meta || meta.id !== input.sessionId || typeof meta.workspaceRoot !== "string") {
        return { ok: false, text: "会话无法读取。" };
      }
      const opened = openRollout({
        files,
        sessionId: input.sessionId,
        pid: process.pid,
        isAlive: nodeProcessAlive,
        now: new Date().toISOString(),
        secrets: [],
      });
      if (!opened.ok) {
        return {
          ok: false,
          text:
            opened.error === "locked"
              ? "会话正在使用。"
              : opened.error === "seq-gap"
                ? "轨迹断号，拒绝恢复。"
                : "轨迹无法恢复。",
        };
      }
      try {
        const events = opened.value.read.events;
        const afterSeq = events.length === 0 ? 0 : events[events.length - 1].seq;
        const started = [...events].reverse().find((event) => event.type === "turn.started");
        const mode =
          typeof meta.mode === "string" && isMode(meta.mode)
            ? meta.mode
            : typeof started?.payload?.mode === "string" && isMode(started.payload.mode)
              ? started.payload.mode
              : "plan";
        const pendingApproval = findPendingApproval(events);
        const pendingUser = findPendingUser(events);
        return {
          ok: true,
          sessionId: input.sessionId,
          workspaceRoot: path.resolve(meta.workspaceRoot),
          mode,
          afterSeq,
          events,
          pendingApproval,
          pendingUser,
          task: typeof started?.payload?.input?.text === "string" ? started.payload.input.text : "",
          budget: started?.payload?.budget,
        };
      } finally {
        opened.value.release();
      }
    },

    async runTurn(input, hooks) {
      const agent = new Agent({
        workspace: input.workspaceRoot,
        home: input.home,
        mode: input.mode,
        sessionId: input.sessionId,
        turnId: input.turnId,
        budget: input.budget,
        script: input.script,
        env: input.env ?? {},
        signal: hooks.signal,
        approve: hooks.approve,
        prior: input.prior,
        resumedFrom: input.resumedFrom,
      });
      for await (const event of agent.stream(input.task)) {
        hooks.onEvent(event);
      }
    },
  };
}

export async function serveMain(io) {
  const { serveStdio } = await import("pub.rh.agent.server/server-node");
  const home =
    typeof io.env?.RUHUI_HOME === "string" && io.env.RUHUI_HOME.trim() !== ""
      ? path.resolve(io.env.RUHUI_HOME)
      : path.join(os.homedir(), ".ruhui");
  let script;
  if (typeof io.env?.RUHUI_SCRIPT === "string" && io.env.RUHUI_SCRIPT !== "") {
    script = JSON.parse(fs.readFileSync(io.env.RUHUI_SCRIPT, "utf8"));
  }
  await serveStdio({
    runtime: createAgentRuntime(),
    stdin: io.stdin,
    stdout: io.stdout,
    home,
    env: io.env ?? process.env,
    script,
  });
}

function findPendingApproval(events) {
  const answered = new Set();
  for (const event of events) {
    if (event.type === "approval.responded" && typeof event.payload?.callId === "string") {
      answered.add(event.payload.callId);
    }
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type === "turn.completed") {
      return null;
    }
    if (event.type === "approval.requested" && !answered.has(event.payload.callId)) {
      return {
        sessionId: event.sessionId,
        turnId: event.turnId,
        callId: event.payload.callId,
        name: event.payload.name,
        hash: event.payload.hash,
        permission: event.payload.permission,
        path: event.payload.path,
        summary: event.payload.summary,
        arguments: event.payload.arguments,
        canonical: event.payload.canonical,
      };
    }
  }
  return null;
}

function findPendingUser(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type === "turn.completed") {
      return null;
    }
    if (event.type === "user.requested") {
      return {
        sessionId: event.sessionId,
        turnId: event.turnId,
        callId: event.payload.callId,
        question: event.payload.question,
      };
    }
  }
  return null;
}

function isMode(value) {
  return value === "plan" || value === "default" || value === "workspace-write" || value === "full";
}

function newId(prefix) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let body = Date.now().toString(36);
  for (let count = 0; count < 6; count += 1) {
    body += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `${prefix}${body}`;
}
