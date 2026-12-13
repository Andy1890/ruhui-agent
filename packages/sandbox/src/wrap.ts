import type { SandboxBackendName } from "./probe.js";

export type SpawnRequest = {
  file: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  stdin?: string;
};

export function wrapCommandRequest(
  backend: SandboxBackendName,
  request: SpawnRequest,
  options: { workspaceRoot: string },
): SpawnRequest {
  if (backend === "bubblewrap") {
    return wrapWithBubblewrap(request, options.workspaceRoot);
  }
  return request;
}

function wrapWithBubblewrap(request: SpawnRequest, workspaceRoot: string): SpawnRequest {
  return {
    file: "bwrap",
    args: [
      "--die-with-parent",
      "--new-session",
      "--unshare-net",
      "--ro-bind",
      "/",
      "/",
      "--bind",
      workspaceRoot,
      workspaceRoot,
      "--chdir",
      request.cwd,
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
      "--",
      request.file,
      ...request.args,
    ],
    cwd: request.cwd,
    timeoutMs: request.timeoutMs,
    stdin: request.stdin,
  };
}
