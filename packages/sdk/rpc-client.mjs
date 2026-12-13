export function createRpcClient(child) {
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  const listeners = [];
  let failed = "";
  let closed = false;
  let notifyClose = () => {};

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    failed += chunk;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
      if (line === "") {
        continue;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      deliver(message);
    }
  });
  child.on("exit", () => {
    closed = true;
    const text = failed.trim() !== "" ? failed.trim() : "App Server 已退出。";
    for (const item of pending.values()) {
      item.reject(new Error(text));
    }
    pending.clear();
    notifyClose();
  });

  function deliver(message) {
    if (typeof message.method === "string" && message.id === undefined) {
      for (const listener of listeners) {
        listener(message.method, message.params ?? {});
      }
      return;
    }
    if (message.id === undefined || !pending.has(message.id)) {
      return;
    }
    const item = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) {
      item.reject(new Error(typeof message.error.message === "string" ? message.error.message : "RPC 错误"));
      return;
    }
    item.resolve(message.result);
  }

  return {
    request(method, params) {
      if (closed) {
        return Promise.reject(new Error(failed.trim() !== "" ? failed.trim() : "App Server 已退出。"));
      }
      const id = nextId;
      nextId += 1;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    onNotification(listener) {
      listeners.push(listener);
      return () => {
        const at = listeners.indexOf(listener);
        if (at !== -1) {
          listeners.splice(at, 1);
        }
      };
    },
    closed() {
      return closed;
    },
    waitClose() {
      if (closed) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        notifyClose = resolve;
      });
    },
    failText() {
      return failed.trim();
    },
  };
}
