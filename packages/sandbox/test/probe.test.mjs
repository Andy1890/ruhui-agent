import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { resolveSandboxBackend, wrapCommandRequest } from "../dist/index.js";

function probe(input) {
  return {
    platform: input.platform,
    hasBubblewrap: () => input.bubblewrap === true,
    hasLandlock: () => input.landlock === true,
    canApplyLandlock: () => input.applyLandlock === true,
  };
}

test("Windows 与 macOS 一律 path-jail", () => {
  for (const platform of ["win32", "darwin"]) {
    assert.equal(resolveSandboxBackend("auto", probe({ platform, bubblewrap: true, landlock: true, applyLandlock: true })), "path-jail");
    assert.equal(resolveSandboxBackend("bubblewrap", probe({ platform, bubblewrap: true })), "path-jail");
    assert.equal(resolveSandboxBackend("landlock", probe({ platform, landlock: true, applyLandlock: true })), "path-jail");
  }
});

test("Linux auto 优先 bubblewrap，其次可施加的 landlock，否则 path-jail", () => {
  assert.equal(resolveSandboxBackend("auto", probe({ platform: "linux", bubblewrap: true, landlock: true, applyLandlock: true })), "bubblewrap");
  assert.equal(resolveSandboxBackend("auto", probe({ platform: "linux", bubblewrap: false, landlock: true, applyLandlock: true })), "landlock");
  assert.equal(resolveSandboxBackend("auto", probe({ platform: "linux", bubblewrap: false, landlock: true, applyLandlock: false })), "path-jail");
  assert.equal(resolveSandboxBackend("auto", probe({ platform: "linux" })), "path-jail");
});

test("显式后端缺失时退回 path-jail，进程选择不抛出", () => {
  assert.equal(resolveSandboxBackend("bubblewrap", probe({ platform: "linux" })), "path-jail");
  assert.equal(resolveSandboxBackend("landlock", probe({ platform: "linux", landlock: true, applyLandlock: false })), "path-jail");
  assert.equal(resolveSandboxBackend("landlock", probe({ platform: "linux", landlock: true, applyLandlock: true })), "landlock");
  assert.equal(resolveSandboxBackend("path-jail", probe({ platform: "linux", bubblewrap: true })), "path-jail");
  assert.equal(resolveSandboxBackend("seatbelt", probe({ platform: "linux", bubblewrap: true })), "bubblewrap");
});

test("bubblewrap 包裹改写启动参数，path-jail 与无法施加的 landlock 保持原请求", () => {
  const request = { file: "node", args: ["-e", "1"], cwd: "/work", timeoutMs: 1000 };
  const wrapped = wrapCommandRequest("bubblewrap", request, { workspaceRoot: "/work" });
  assert.equal(wrapped.file, "bwrap");
  assert.equal(wrapped.args.includes("--unshare-net"), true);
  assert.equal(wrapped.args.includes("/work"), true);
  assert.deepEqual(wrapped.args.slice(-4), ["--", "node", "-e", "1"]);
  assert.equal(wrapCommandRequest("path-jail", request, { workspaceRoot: "/work" }), request);
  assert.equal(wrapCommandRequest("landlock", request, { workspaceRoot: "/work" }), request);
});

test("路径监禁源码不宣称其它后端；探测与包裹源码可写后端名", () => {
  const jail = fs.readFileSync(new URL("../src/path-jail.ts", import.meta.url), "utf8");
  const probeSource = fs.readFileSync(new URL("../src/probe.ts", import.meta.url), "utf8");
  const wrapSource = fs.readFileSync(new URL("../src/wrap.ts", import.meta.url), "utf8");
  assert.equal(jail.includes("bubblewrap"), false);
  assert.equal(jail.includes("landlock"), false);
  assert.equal(probeSource.includes("bubblewrap"), true);
  assert.equal(wrapSource.includes("bubblewrap"), true);
});
