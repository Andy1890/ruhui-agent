export type JsonRpcId = number | string;

export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
};

export type JsonRpcSuccess = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
};

export type JsonRpcFailure = {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: { code: number; message: string; data?: unknown };
};

export type JsonRpcNotification = {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
};

export type JsonRpcMessage = JsonRpcRequest | JsonRpcSuccess | JsonRpcFailure | JsonRpcNotification;

export const errorParse = -32700;
export const errorInvalidRequest = -32600;
export const errorMethodNotFound = -32601;
export const errorInvalidParams = -32602;
export const errorInternal = -32603;
export const errorApplication = -32000;

export function parseLine(line: string): { ok: true; value: JsonRpcRequest } | { ok: false; error: JsonRpcFailure } {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { ok: false, error: failure(null, errorParse, "解析错误") };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: failure(null, errorInvalidRequest, "无效请求") };
  }
  const message = value as Record<string, unknown>;
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string" || message.method === "") {
    return { ok: false, error: failure(idOf(message.id), errorInvalidRequest, "无效请求") };
  }
  return {
    ok: true,
    value: {
      jsonrpc: "2.0",
      id: message.id as JsonRpcId | undefined,
      method: message.method,
      params: message.params,
    },
  };
}

export function success(id: JsonRpcId, result: unknown): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

export function failure(id: JsonRpcId | null, code: number, message: string, data?: unknown): JsonRpcFailure {
  const error: JsonRpcFailure["error"] = { code, message };
  if (data !== undefined) {
    error.data = data;
  }
  return { jsonrpc: "2.0", id, error };
}

export function notification(method: string, params: unknown): JsonRpcNotification {
  return { jsonrpc: "2.0", method, params };
}

export function encode(message: JsonRpcMessage): string {
  return `${JSON.stringify(message)}\n`;
}

function idOf(value: unknown): JsonRpcId | null {
  if (typeof value === "number" || typeof value === "string") {
    return value;
  }
  return null;
}
