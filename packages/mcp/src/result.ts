export type McpToolResult = {
  status: "ok" | "error";
  content: { type: "text"; text: string }[];
  artifacts: [];
  sideEffects: [];
  correctiveHint?: string;
};

export function mcpCallResult(value: unknown): McpToolResult {
  const source = value !== null && typeof value === "object" ? value as { content?: unknown; isError?: unknown } : {};
  const blocks = Array.isArray(source.content) ? source.content : [];
  const content = blocks.flatMap((block) => {
    if (block === null || typeof block !== "object") {
      return [];
    }
    const text = (block as { type?: unknown; text?: unknown }).text;
    if ((block as { type?: unknown }).type !== "text" || typeof text !== "string") {
      return [];
    }
    return [{ type: "text" as const, text }];
  });
  const body = content.length > 0 ? content : [{ type: "text" as const, text: "" }];
  if (source.isError === true) {
    const hint = body.map((block) => block.text).find((text) => text.trim() !== "") ?? "MCP 工具返回错误。";
    return { status: "error", content: body, artifacts: [], sideEffects: [], correctiveHint: hint };
  }
  return { status: "ok", content: body, artifacts: [], sideEffects: [] };
}
