export type SandboxBackendName = "path-jail" | "bubblewrap" | "landlock";

export type SandboxBackendRequest = "auto" | SandboxBackendName;

export type SandboxProbe = {
  platform: string;
  hasBubblewrap(): boolean;
  hasLandlock(): boolean;
  canApplyLandlock(): boolean;
};

const pathJail: SandboxBackendName = "path-jail";

export function resolveSandboxBackend(requested: string, probe: SandboxProbe): SandboxBackendName {
  const want = normalizeRequest(requested);
  if (probe.platform === "win32" || probe.platform === "darwin") {
    return pathJail;
  }
  if (probe.platform !== "linux") {
    return pathJail;
  }
  const available = linuxAvailable(probe);
  if (want === "auto") {
    return available[0] ?? pathJail;
  }
  if (available.includes(want)) {
    return want;
  }
  return pathJail;
}

function normalizeRequest(requested: string): SandboxBackendRequest {
  if (requested === "auto" || requested === "path-jail" || requested === "bubblewrap" || requested === "landlock") {
    return requested;
  }
  return "auto";
}

function linuxAvailable(probe: SandboxProbe): SandboxBackendName[] {
  const list: SandboxBackendName[] = [];
  if (probe.hasBubblewrap()) {
    list.push("bubblewrap");
  }
  if (probe.hasLandlock() && probe.canApplyLandlock()) {
    list.push("landlock");
  }
  return list;
}
