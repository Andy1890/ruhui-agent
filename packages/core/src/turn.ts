import { parseBudget, type Budget, type Consumed } from "./budget.js";
import { fail, ok, type Result } from "./result.js";
import { sessionIdPattern, turnIdPattern } from "./schema-version.js";

export const sessionModes = ["plan", "default", "workspace-write", "full"] as const;
export type SessionMode = (typeof sessionModes)[number];

export const turnStatuses = [
  "running",
  "waiting_user",
  "waiting_approval",
  "approval_denied",
  "completed",
  "failed",
  "cancelled",
  "budget_exhausted",
] as const;
export type TurnStatus = (typeof turnStatuses)[number];

export type UserInput = { text: string };

export type Turn = {
  id: string;
  sessionId: string;
  input: UserInput;
  status: TurnStatus;
  mode: SessionMode;
  budget: Budget;
  consumed: Consumed;
};

export type TurnInput = {
  id: string;
  sessionId: string;
  input: UserInput;
  mode: string;
  budget: Budget;
  status?: string;
};

export function parseMode(value: unknown): Result<SessionMode> {
  if (value === "plan" || value === "default" || value === "workspace-write" || value === "full") {
    return ok(value);
  }
  return fail("mode");
}

export function createTurn(input: TurnInput): Result<Turn> {
  if (!turnIdPattern.test(input.id)) {
    return fail("turn-id");
  }
  if (!sessionIdPattern.test(input.sessionId)) {
    return fail("session-id");
  }
  if (typeof input.input?.text !== "string" || input.input.text.trim() === "") {
    return fail("input");
  }
  const mode = parseMode(input.mode);
  if (!mode.ok) {
    return mode;
  }
  const budget = parseBudget(input.budget);
  if (!budget.ok) {
    return budget;
  }
  const status = input.status ?? "running";
  if (!(turnStatuses as readonly string[]).includes(status)) {
    return fail("turn-status");
  }
  return ok({
    id: input.id,
    sessionId: input.sessionId,
    input: { text: input.input.text },
    status: status as TurnStatus,
    mode: mode.value,
    budget: budget.value,
    consumed: {},
  });
}
