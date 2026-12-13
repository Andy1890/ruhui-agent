const sourcePattern = /^[a-z][a-z0-9_]*$/;
const toolPattern = /^[a-z][a-z0-9_]*$/;

export function mcpPublicName(source: string, toolName: string): string | null {
  if (!sourcePattern.test(source)) {
    return null;
  }
  const tool = toolName.trim().toLowerCase().replaceAll("-", "_");
  if (!toolPattern.test(tool)) {
    return null;
  }
  return `mcp_${source}__${tool}`;
}
