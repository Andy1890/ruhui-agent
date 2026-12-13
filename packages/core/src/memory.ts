export const maxMemoryLines = 200;

export type MemoryIndex =
  | { kind: "missing"; path: string }
  | { kind: "ready"; path: string; text: string; lines: number }
  | { kind: "overflow"; path: string; text: string; lines: number };

export type MemoryRetriever = {
  loadProjectIndex(workspaceRoot: string): MemoryIndex;
};

export function inspectMemoryText(path: string, text: string | null): MemoryIndex {
  if (text === null) {
    return { kind: "missing", path };
  }
  const lines = countLines(text);
  if (lines > maxMemoryLines) {
    return { kind: "overflow", path, text, lines };
  }
  return { kind: "ready", path, text, lines };
}

export function presentMemory(index: MemoryIndex): string | null {
  if (index.kind === "missing") {
    return null;
  }
  if (index.kind === "overflow") {
    return `长期记忆：${index.path} 有 ${index.lines} 行，超过 ${maxMemoryLines} 行上限，未注入全文。请先合并旧条目。`;
  }
  if (index.text.trim() === "") {
    return null;
  }
  return `长期记忆：\n${index.path}\n${index.text}`;
}

export function countLines(text: string): number {
  if (text === "") {
    return 0;
  }
  const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const parts = normalized.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") {
    return parts.length - 1;
  }
  return parts.length;
}
