import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const order = ["core", "providers", "sandbox", "tools", "mcp", "server", "sdk", "cli"];
const registry = "https://registry.npmjs.org/";

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", shell: process.platform === "win32" });
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
    process.exit(result.status ?? 1);
  }
  return result;
}

run(process.execPath, [path.join(root, "scripts", "sync-schema.mjs")]);
const license = path.join(root, "LICENSE");
for (const name of order) {
  fs.copyFileSync(license, path.join(root, "packages", name, "LICENSE"));
}
run("npm", ["test"]);
run("npm", ["run", "lint"]);

for (const name of order) {
  const dir = path.join(root, "packages", name);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  process.stdout.write(`发布 ${pkg.name}@${pkg.version} (tag next)\n`);
  run("npm", ["publish", "--access", "public", "--tag", "next", "--registry", registry], dir);
}

process.stdout.write("预览包已发布到 npm next。\n");
process.stdout.write("安装 CLI：npm install -g pub.rh.agent.cli@next\n");
process.stdout.write("安装伞包：npm install pub.rh.agent@next\n");
