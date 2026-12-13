import { catalogMcpTool, mcpCallResult, mcpToolPermissions, mergeMcpServers } from "./dist/index.js";
import { connectHttp } from "./http-node.mjs";
import { connectStdio } from "./stdio-node.mjs";

export async function connectHub(input) {
  const servers = mergeMcpServers(input.user?.mcpServers, input.project?.mcpServers);
  const tools = [];
  const warnings = [];
  const clients = [];
  for (const server of servers) {
    if (!/^[a-z][a-z0-9_]*$/.test(server.name)) {
      const text = `名称 ${server.name} 不能作为来源。`;
      if (server.required) {
        await closeClients(clients);
        return { ok: false, text: failureText(server.name, text, true) };
      }
      warnings.push(failureText(server.name, text, false));
      continue;
    }
    try {
      assertTransport(server);
      const client = server.transport === "http" ? await connectHttp(server) : await connectStdio(server);
      clients.push(client);
      const permissions = mcpToolPermissions(server.userPermissions);
      for (const listed of client.tools) {
        const tool = catalogMcpTool(server.name, listed, permissions);
        if (tool) {
          tools.push(tool);
        }
      }
    } catch (error) {
      const reason = error instanceof Error && error.message ? error.message : "连不上。";
      if (server.required) {
        await closeClients(clients);
        return { ok: false, text: failureText(server.name, reason, true) };
      }
      warnings.push(failureText(server.name, reason, false));
    }
  }
  return {
    ok: true,
    tools,
    warnings,
    async call(tool, args) {
      const client = clients.find((item) => item.name === tool.origin?.source);
      if (!client || !tool.origin) {
        return mcpCallResult({ content: [{ type: "text", text: "MCP 工具没有连接。" }], isError: true });
      }
      return mcpCallResult(await client.call(tool.origin.name, args));
    },
    close() {
      return closeClients(clients);
    },
  };
}

function assertTransport(server) {
  if (server.transport === "http") {
    if (!server.url) {
      throw new Error("缺少 url。");
    }
    return;
  }
  if (!server.command) {
    throw new Error("缺少 command。");
  }
}

function failureText(name, reason, required) {
  const tail = required ? "required 为 true，推理没有开始。" : "required 为 false，任务仍会开始。";
  const detail = reason.endsWith("。") ? reason : `${reason}。`;
  return `MCP 服务器 ${name} 连不上：${detail}${tail}`;
}

async function closeClients(clients) {
  for (const client of clients) {
    await client.close();
  }
}
