# RuHui Agent / 如辉 Agent

如辉 Agent 是一个开源、通用、可嵌入的 Agent 运行时，规范标识是 `pub.rh.agent`。模型负责提议下一步，运行时负责把这一步变成受约束、可恢复的执行。

第一个应用场景是智能编程。交互界面会做成 IDE，作为这个运行时的客户端。编辑器还不在本仓库里。内核继续保持通用，后面的场景沿用同一套权限和会话。

版权人是广州如辉物联网科技有限公司。官网：https://www.rh.pub/

## 许可证

本项目使用 [MIT License](LICENSE)。你可以商用，也可以二次开发后闭源分发。再分发时保留版权声明和 MIT 许可文本。衍生产品不必开源。

商标不随许可证转让，见 [TRADEMARK.md](TRADEMARK.md)。专利声明见 [PATENTS.md](PATENTS.md)，它不增加开源义务。

## 当前状态

这是 **0.0.x 预览版本**（npm 发行标签 `next`，不是 `latest`）。协议字段仍可能变更，不承诺稳定嵌入 API。Windows 上的沙箱后端是 `path-jail`，不是内核级沙箱；Linux 上只有环境真正启用 bubblewrap 或 Landlock 时，`doctor` 才会打印对应名称。

安装预览 CLI：

```text
npm install -g pub.rh.agent.cli@next
ruhui doctor
```

同进程调用：

```text
npm install pub.rh.agent@next
```

```js
import { Agent } from "pub.rh.agent";

const agent = new Agent({
  workspace: process.cwd(),
  mode: "plan",
});
const result = await agent.run("阅读本目录");
```

省略 `mode` 时是 `plan`。要询问写入时显式传入 `default`。仓库里也可以直接运行 `node packages/cli/ruhui.mjs`。离线示例在 `examples/meeting-notes`（笔记摘要）和 `examples/mcp-echo`（本地 stdio MCP 回声），都不访问网络。

如辉 Token API（https://api.rh.pub/）将来只是一个可选的模型地址，不是运行依赖。

## 开发

本地检查：

```text
npm ci
npm test
npm run lint
npm run eval
```

目标运行时是 Node.js 26.13.0 或更高版本。贡献方式见 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题请发到 [SECURITY.md](SECURITY.md) 中的邮箱，不要开公开 Issue。
