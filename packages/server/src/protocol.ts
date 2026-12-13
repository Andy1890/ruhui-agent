export const protocolName = "pub.rh.agent.rpc";
export const protocolVersion = "0.0";
export const serverName = "pub.rh.agent";
export const serverVersion = "0.0.1";

export const rpcMethods = [
  "initialize",
  "session.create",
  "session.resume",
  "turn.start",
  "turn.interrupt",
  "approval.respond",
  "user.respond",
] as const;

export const rpcNotifications = [
  "turn.started",
  "message.delta",
  "tool.started",
  "tool.finished",
  "approval.requested",
  "user.requested",
  "turn.completed",
  "log",
] as const;

export type RpcMethod = (typeof rpcMethods)[number];
export type RpcNotification = (typeof rpcNotifications)[number];

export type InitializeResult = {
  protocol: typeof protocolName;
  protocolVersion: typeof protocolVersion;
  server: { name: typeof serverName; version: string };
  capabilities: {
    methods: readonly string[];
    notifications: readonly string[];
  };
};

export function initializeResult(version = serverVersion): InitializeResult {
  return {
    protocol: protocolName,
    protocolVersion,
    server: { name: serverName, version },
    capabilities: {
      methods: [...rpcMethods],
      notifications: [...rpcNotifications],
    },
  };
}
