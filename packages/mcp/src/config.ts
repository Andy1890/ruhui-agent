export type McpServerConfig = {
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args: string[];
  url?: string;
  required: boolean;
  userPermissions?: string[];
};

export function mergeMcpServers(user: unknown, project: unknown): McpServerConfig[] {
  const userMap = serverMap(user);
  const projectMap = serverMap(project);
  const names = [...new Set([...Object.keys(projectMap), ...Object.keys(userMap)])].sort();
  return names.map((name) => {
    const source = { ...projectMap[name], ...userMap[name] };
    const permissions = Object.hasOwn(userMap, name) ? readPermissions(userMap[name]) : undefined;
    return {
      name,
      transport: source.transport === "http" ? "http" : "stdio",
      command: typeof source.command === "string" ? source.command : undefined,
      args: Array.isArray(source.args) ? source.args.filter((item): item is string => typeof item === "string") : [],
      url: typeof source.url === "string" ? source.url : undefined,
      required: source.required === true,
      userPermissions: permissions,
    };
  });
}

function serverMap(value: unknown): Record<string, Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const map: Record<string, Record<string, unknown>> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      map[key] = item as Record<string, unknown>;
    }
  }
  return map;
}

function readPermissions(server: Record<string, unknown>): string[] | undefined {
  if (!Array.isArray(server.permissions)) {
    return undefined;
  }
  return server.permissions.filter((item): item is string => typeof item === "string");
}
