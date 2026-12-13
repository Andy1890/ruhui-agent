import readline from "node:readline";

export function cliApprove(stdin) {
  if (!stdin || typeof stdin.on !== "function") {
    return async () => undefined;
  }
  const terminal = stdin.isTTY === true;
  const lines = [];
  let ended = false;
  let waiting = null;
  const prompts = readline.createInterface({ input: stdin, crlfDelay: Infinity, terminal: false });
  prompts.on("line", (line) => {
    lines.push(line);
    settle();
  });
  prompts.on("close", () => {
    ended = true;
    settle();
  });
  return async (request) => answerFor(request, (await nextLine()).trim());

  function nextLine() {
    if (lines.length > 0) {
      return Promise.resolve(lines.shift());
    }
    if (ended) {
      return Promise.resolve("");
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) {
          return;
        }
        settled = true;
        if (waiting === finish) {
          waiting = null;
        }
        resolve(value);
      };
      waiting = finish;
      if (!terminal) {
        // 已在管道里的一行会晚于当前轮询到达。空管道不能一直等。
        setTimeout(() => finish(""), 100);
      }
    });
  }

  function settle() {
    if (!waiting) {
      return;
    }
    if (lines.length > 0) {
      waiting(lines.shift());
    } else if (ended) {
      waiting("");
    }
  }
}

function answerFor(request, line) {
  const decision = decisionFor(line);
  if (!decision) {
    return undefined;
  }
  return { hash: request.hash, decision };
}

function decisionFor(line) {
  if (line === "y") {
    return "allow_once";
  }
  if (line === "n") {
    return "deny";
  }
  if (line === "session") {
    return "allow_session";
  }
  return "";
}
