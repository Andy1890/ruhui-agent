import fs from "node:fs";
import { spawnSync } from "node:child_process";

export function nodeSandboxProbe() {
  return {
    platform: process.platform,
    hasBubblewrap() {
      return commandExists("bwrap");
    },
    hasLandlock() {
      return landlockListed();
    },
    canApplyLandlock() {
      return false;
    },
  };
}

function commandExists(name) {
  const probe = process.platform === "win32" ? "where" : "which";
  const result = spawnSync(probe, [name], { encoding: "utf8", windowsHide: true });
  return result.status === 0;
}

function landlockListed() {
  try {
    const body = fs.readFileSync("/sys/kernel/security/lsm", "utf8");
    return body.split(",").map((item) => item.trim()).includes("landlock");
  } catch {
    return false;
  }
}
