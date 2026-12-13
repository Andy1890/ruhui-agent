import type { ToolPermission } from "pub.rh.agent.tools";

const defaults = ["network", "approval"] as const;
const allowed = new Set<string>(["read", "network", "approval"]);
const order = ["read", "network", "approval"] as const;

export function mcpToolPermissions(user: readonly string[] | undefined): readonly ToolPermission[] {
  if (!user || user.length === 0 || user.some((item) => !allowed.has(item))) {
    return defaults;
  }
  const selected = order.filter((item) => user.includes(item));
  return selected.length > 0 ? selected : defaults;
}
