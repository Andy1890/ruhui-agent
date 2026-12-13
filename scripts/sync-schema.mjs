import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "schema", "config.schema.json");
const targets = [
  path.join(root, "packages", "sdk", "schema", "config.schema.json"),
  path.join(root, "docs", "config.schema.json"),
];

const body = fs.readFileSync(source);
for (const target of targets) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, body);
}
