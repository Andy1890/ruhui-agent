import readline from "node:readline";
import { createAppServer, encode, parseLine } from "./dist/index.js";

export async function serveStdio(options) {
  const { runtime, stdin, stdout, home, env, script, serverVersion } = options;
  const server = createAppServer({ runtime, home, env, script, serverVersion });
  const input = readline.createInterface({ input: stdin, crlfDelay: Infinity, terminal: false });
  const queue = [];
  let working = Promise.resolve();
  let closed = false;

  function emit(message) {
    stdout.write(encode(message));
  }

  input.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed === "") {
      return;
    }
    queue.push(trimmed);
    working = working.then(drain, drain);
  });

  input.on("close", () => {
    closed = true;
  });

  async function drain() {
    while (queue.length > 0) {
      const line = queue.shift();
      const parsed = parseLine(line);
      if (!parsed.ok) {
        emit(parsed.error);
        continue;
      }
      await server.handle(parsed.value, emit);
    }
  }

  await new Promise((resolve) => {
    input.on("close", resolve);
    if (closed) {
      resolve();
    }
  });
  await working;
}
