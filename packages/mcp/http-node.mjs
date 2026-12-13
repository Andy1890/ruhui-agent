import { openClient } from "./stdio-node.mjs";

export async function connectHttp(server) {
  const url = new URL(server.url);
  let sessionId = "";
  let legacy = null;
  const pending = new Map();
  let nextId = 1;

  async function request(method, params) {
    const id = nextId;
    nextId += 1;
    const message = { jsonrpc: "2.0", id, method, params };
    if (legacy) {
      return postLegacy(message);
    }
    const response = await fetch(url, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(message),
    });
    if (response.status === 405) {
      await response.text();
      await openLegacy();
      return postLegacy(message);
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}。`);
    }
    const received = response.headers.get("mcp-session-id");
    if (received) {
      sessionId = received;
    }
    const type = response.headers.get("content-type") ?? "";
    const body = type.includes("text/event-stream") ? await readSseMessage(response, id) : await response.json();
    return takeResult(body);
  }

  async function notify(method) {
    const message = { jsonrpc: "2.0", method };
    const target = legacy ? legacy.endpoint : url;
    const response = await fetch(target, { method: "POST", headers: headers(), body: JSON.stringify(message) });
    await response.text();
  }

  function headers() {
    return {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-03-26",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    };
  }

  async function openLegacy() {
    const response = await fetch(url, { headers: { accept: "text/event-stream" } });
    if (!response.ok || !response.body) {
      throw new Error("旧式 SSE 不可用。");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let endpoint = "";
    const pump = (async () => {
      while (true) {
        const read = await reader.read();
        if (read.done) {
          break;
        }
        buffer += decoder.decode(read.value, { stream: true });
        const taken = takeEvents(buffer);
        buffer = taken.rest;
        for (const item of taken.events) {
          if (item.event === "endpoint" && endpoint === "") {
            endpoint = new URL(item.data, url).toString();
          } else if (item.data !== "") {
            let message;
            try {
              message = JSON.parse(item.data);
            } catch {
              continue;
            }
            const waiter = pending.get(message.id);
            if (waiter) {
              pending.delete(message.id);
              waiter(message);
            }
          }
        }
      }
    })();
    const deadline = Date.now() + 3000;
    while (endpoint === "" && Date.now() < deadline) {
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
    }
    if (endpoint === "") {
      await reader.cancel();
      throw new Error("旧式 SSE 没有给出端点。");
    }
    legacy = { endpoint, reader, pump };
  }

  function postLegacy(message) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(message.id);
        reject(new Error("等待响应超时。"));
      }, 3000);
      pending.set(message.id, (body) => {
        clearTimeout(timer);
        try {
          resolve(takeResult(body));
        } catch (error) {
          reject(error);
        }
      });
      fetch(legacy.endpoint, { method: "POST", headers: headers(), body: JSON.stringify(message) }).then((response) => {
        if (!response.ok && response.status !== 202) {
          clearTimeout(timer);
          pending.delete(message.id);
          reject(new Error(`HTTP ${response.status}。`));
        }
      }).catch((error) => {
        clearTimeout(timer);
        pending.delete(message.id);
        reject(error);
      });
    });
  }

  try {
    return await openClient(server.name, request, notify, async () => {
      if (legacy) {
        await legacy.reader.cancel();
      }
    });
  } catch (error) {
    if (legacy) {
      await legacy.reader.cancel();
    }
    throw error;
  }
}

function takeResult(message) {
  if (!message || typeof message !== "object") {
    throw new Error("服务器返回的不是 JSON-RPC。");
  }
  if (message.error) {
    const text = typeof message.error.message === "string" ? message.error.message : "服务器返回错误。";
    throw new Error(text);
  }
  return message.result;
}

async function readSseMessage(response, id) {
  if (!response.body) {
    throw new Error("SSE 响应是空的。");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const read = await reader.read();
    buffer += decoder.decode(read.value ?? new Uint8Array(), { stream: !read.done });
    const taken = takeEvents(buffer);
    buffer = taken.rest;
    for (const item of taken.events) {
      if (item.data === "") {
        continue;
      }
      const message = JSON.parse(item.data);
      if (message.id === id) {
        await reader.cancel();
        return message;
      }
    }
    if (read.done) {
      break;
    }
  }
  throw new Error("SSE 响应里没有结果。");
}

function takeEvents(buffer) {
  const events = [];
  let rest = buffer.replaceAll("\r\n", "\n");
  while (true) {
    const split = rest.indexOf("\n\n");
    if (split === -1) {
      break;
    }
    const raw = rest.slice(0, split);
    rest = rest.slice(split + 2);
    let event = "message";
    const data = [];
    for (const line of raw.split("\n")) {
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).trim());
      }
    }
    events.push({ event, data: data.join("\n") });
  }
  return { events, rest };
}
