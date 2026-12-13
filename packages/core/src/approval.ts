export const approvalDecisions = ["allow_once", "allow_session", "deny"] as const;
export type ApprovalDecisionName = (typeof approvalDecisions)[number];

export type ApprovalRequest = {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
  canonical: string;
  path: string;
  permission: string;
  hash: string;
  summary: string;
};

export type ApprovalAnswer = {
  hash: string;
  decision: ApprovalDecisionName;
};

export type ApprovalGrant = {
  tool: string;
  hash: string;
  decision: "allow_once" | "allow_session";
};

export function isApprovalDecision(value: string): value is ApprovalDecisionName {
  return (approvalDecisions as readonly string[]).includes(value);
}
