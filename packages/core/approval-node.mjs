import { createHash } from "node:crypto";
import { canonical } from "./dist/index.js";

export function approvalHash(name, args) {
  return createHash("sha256").update(`${name}\n${canonical(args)}`, "utf8").digest("hex");
}
