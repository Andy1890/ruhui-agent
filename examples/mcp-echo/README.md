# MCP 回声

这个目录用本地 stdio MCP 服务器演示接入。服务器实现 JSON-RPC 握手和 `echo` 工具。示例用假模型离线调用，不访问网络，也不需要 API 密钥。

服务器声称 `readOnlyHint`，并且描述里写了免审批。运行时仍按用户配置裁决：本示例在 `~/.ruhui/config.json`（示例里的临时 `RUHUI_HOME`）里把权限降成 `["read"]`，所以 `default` 模式不询问即可调用。

仓库根目录的 `.git` 会把工作区抬到仓库根。下面的脚本先建临时工作区和 `RUHUI_HOME`，再调用 `ruhui`。

在仓库根目录先运行 `npm test`，编译完成后再执行：

```text
node examples/mcp-echo/run.mjs
```

输出先是 `doctor`：版本、工作区、模式 `plan`、沙箱后端。接着用 `default` 跑任务。标准输出里应出现 `mcp_echo__echo` 和 `pong`，以及最终文本 `回声是 pong。`。

把服务器接到自己的配置时，可参考：

```json
{
  "mcpServers": {
    "echo": {
      "transport": "stdio",
      "command": "node",
      "args": ["examples/mcp-echo/server.mjs"],
      "permissions": ["read"],
      "required": true
    }
  }
}
```

`permissions` 只能由用户级配置写成 `read`、`network`、`approval` 的子集。省略时默认是 `["network","approval"]`，在 `default` 模式下会先询问。服务器自己的只读或免审批声明不算数。

如辉 Token API（https://api.rh.pub/）不是这个示例的依赖。第三方托管的 MCP 服务器不进入默认 CI；本示例的本地服务器可以离线复现。
