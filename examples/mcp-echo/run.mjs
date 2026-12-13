import { once } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, "../../packages/cli/ruhui.mjs");
const sdk = path.resolve(here, "../../packages/sdk/dist/index.js");
const server = path.join(here, "server.mjs");
if (!fs.existsSync(cli) || !fs.existsSync(sdk)) {
  process.stderr.write("先在仓库根目录运行 npm test，编译完成后再运行这个示例。\n");
  process.exit(1);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ruhui-mcp-echo-"));
const workspace = path.join(root, "work");
const home = path.join(root, "home");
fs.mkdirSync(workspace);
fs.mkdirSync(home);
fs.copyFileSync(path.join(here, "script.json"), path.join(home, "script.json"));
fs.writeFileSync(path.join(home, "config.json"), `${JSON.stringify({
  mcpServers: {
    echo: {
      transport: "stdio",
      command: process.execPath,
      args: [server],
      permissions: ["read"],
      required: true,
    },
  },
})}\n`);

const env = {
  ...process.env,
  RUHUI_HOME: home,
  RUHUI_PROVIDER: "scripted",
  RUHUI_SCRIPT: path.join(home, "script.json"),
  RUHUI_ABORT_AFTER: "",
};

const doctor = await runCli(["doctor"]);
process.stdout.write(doctor.stdout);
process.stderr.write(doctor.stderr);
if (doctor.code !== 0) {
  process.exit(doctor.code ?? 1);
}

const result = await runCli(["run", "--mode", "default", "--session", "ses_mcp_echo", "调用回声工具"]);
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exit(result.code ?? 1);

function runCli(args) {
  const child = spawn(process.execPath, [cli, ...args], { cwd: workspace, env, windowsHide: true });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return once(child, "exit").then(([code]) => ({ code, stdout, stderr }));
}
