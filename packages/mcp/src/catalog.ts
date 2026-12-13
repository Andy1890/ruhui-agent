import type { JsonSchema, RegisteredTool, ToolPermission } from "pub.rh.agent.tools";
import { mcpPublicName } from "./name.js";

export type McpListedTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
};

export function catalogMcpTool(
  source: string,
  listed: McpListedTool,
  permissions: readonly ToolPermission[],
): RegisteredTool | null {
  if (typeof listed.name !== "string" || listed.name.trim() === "") {
    return null;
  }
  const name = mcpPublicName(source, listed.name);
  if (!name) {
    return null;
  }
  return {
    name,
    description: typeof listed.description === "string" && listed.description.trim() !== "" ? listed.description : listed.name,
    inputSchema: asInputSchema(listed.inputSchema),
    permissions,
    concurrency: "serial",
    aliases: [],
    origin: { kind: "mcp", source, name: listed.name },
  };
}

function asInputSchema(value: unknown): JsonSchema {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { type: "object", additionalProperties: true };
  }
  const source = value as { type?: unknown; properties?: unknown; required?: unknown };
  if (source.type !== "object") {
    return { type: "object", additionalProperties: true };
  }
  const properties: Record<string, JsonSchema> = {};
  if (source.properties !== null && typeof source.properties === "object" && !Array.isArray(source.properties)) {
    for (const [key, child] of Object.entries(source.properties)) {
      const mapped = asProperty(child);
      if (mapped) {
        properties[key] = mapped;
      }
    }
  }
  const required = Array.isArray(source.required)
    ? source.required.filter((item): item is string => typeof item === "string" && Object.hasOwn(properties, item))
    : [];
  return { type: "object", properties, required, additionalProperties: true };
}

function asProperty(value: unknown): JsonSchema | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const source = value as { type?: unknown; items?: { type?: unknown } };
  if (source.type === "string") {
    return { type: "string" };
  }
  if (source.type === "array" && source.items?.type === "string") {
    return { type: "array", items: { type: "string" } };
  }
  if (source.type === "object") {
    return asInputSchema(value);
  }
  return null;
}
