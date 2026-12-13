# 变更记录

## 未发布

- P2-3：`delegate_task` 创建同构子会话。深度最多 3；工具白名单必须是父工具集的子集；子任务的工具调用计入父预算。
- P2-2：SDK `Agent` 可选 `transport: "subprocess"`，经 `ruhui serve` 走 JSON-RPC；`run`/`stream` 事件语义与同进程一致，审批仍通过 `approve` 回调。
- P2-1：`pub.rh.agent.server` 提供 stdio JSON-RPC App Server，方法与通知对齐 Phase 0/1 样例；`turn.start` 立即 `accepted`；断线后 `session.resume` 可接上挂起审批；`ruhui serve` 启动该协议。
- 建立仓库工程基线：MIT 许可、架构测试、数据夹具和跨平台 CI。
- P0-1：核心类型覆盖 Session、Turn、Budget、ToolResult 和轨迹事件信封，`schemaVersion` 固定为 1。
- P0-2：轨迹追加前打码，半行丢弃，断号和未知 `schemaVersion` 拒绝恢复且不改写，死进程可以接管 `writer.lock`。
- P0-3：假 Provider 按脚本回放文本或工具调用，同一脚本两次结果相同，不访问网络。
- P0-4：Loop 完成组包、推理、工具观察和停止；预算、连续失败、无法解析和轨迹不可写都会结束本轮，且不调用文件系统。
- P0-5：工具运行时按解析、校验、权限、执行、归一化处理调用。未知工具不执行，批次里有串行工具时整体串行。
- P0-6：路径监禁在解析 `..`、绝对路径、盘符和符号链接之后，仍拒绝工作区外的目标，并且不读取区外文件。
- P0-7：文件工具可以列出、读取、搜索、写入和精确替换工作区内的文件。缺字段不会写入；读取后被改动的文件必须重新读取才能替换。
- P0-8：命令工具按参数数组执行，默认不经过外壳。危险命令在进程启动前拒绝；超时会终止进程，结果标明沙箱 `path-jail`。
- P0-9：`update_plan` 只在模型调用时改写步骤清单。`ask_user` 挂起本轮并等待回答，不发明用户答复。
- P0-10：OpenAI 兼容 Provider 解析流式工具调用和用量。连接失败、429 和 5xx 最多请求 3 次；鉴权失败和其它 4xx 不再请求。地址只使用配置的 `baseUrl`。
- P0-11：上下文按基础指令、能力、环境快照、项目指令和工具 schema 的顺序组装。同层有 `RUHUI.md` 时不读取 `AGENTS.md`；指令文件超过 32 KiB 时截断，用户消息仍保留。
- P0-12：`ruhui run`、`ruhui resume` 和 `ruhui doctor` 使用 Phase 0 退出码。假模型可以跑通笔记摘要、缺参数、越界读取、危险命令、中断恢复和预算耗尽。`doctor` 打印的沙箱后端是 `path-jail`。
- P0-13：同进程 SDK 的 `run` 返回最终文本、会话标识和终态。`stream` 交出 `message.delta`、`tool.started`、`tool.finished`、`user.requested` 和 `turn.completed`。只读验收使用 `plan`。
- P0-14：超过 32 KiB 的工具输出写入 `blobs/`，上下文只保留原始字节数和路径。最近一条用户消息仍留在上下文中，不调用模型做摘要。
- P0-15：`examples/meeting-notes` 使用假模型离线生成含三则事实的 `summary.md`。`doctor` 打印版本、工作区和沙箱 `path-jail`。
- P1-1：策略按命令行与用户拒绝、硬编码危险命令、当前模式的顺序裁决。项目配置只能再增加拒绝，不能把模式放宽，也不能取消危险命令拒绝。
- P1-2：配置和命令行接受 `plan`、`default`、`workspace-write`、`full`。省略模式仍是 `plan`，项目配置不能放宽，标准输出不是终端时也不会变成 `full`。`full` 不关闭路径监禁，也不关闭危险命令拒绝。
- P1-3：写入和命令的审批绑定参数哈希。`allow_once` 只放行一次，`allow_session` 在本会话覆盖同一哈希，`deny` 不执行。没有回答时停在 `waiting_approval`，退出码 3。
- P1-4：交互终端用 `y`、`n` 或 `session` 回答审批。其他输入不放行。没有回答时仍停在 `waiting_approval`，退出码 3。
- P1-5：MCP 用 stdio 或 Streamable HTTP 接入，工具名是 `mcp_<来源>__<工具名>`。`required: false` 连不上只警告；`required: true` 在推理前失败。服务器不能把自己声明成免审批。
- P1-6：推迟工具超过 40 个，或 schema 估计超过上下文窗口的 10% 时，上下文只放 `tool_search`、`tool_describe`、`tool_call`。检索是 BM25 加精确名称，不调用模型。项目配置只能把阈值改小。
- P1-7：`when: always` 的技能正文和 `apply: always` 的规则计入 32 KiB。`when: model` 只常驻名称、描述和路径。路径规则在匹配文件被读取或写入时注入。技能不能免审批。提议在接受之前只留在临时文件。
- P1-8：Hook 只运行本地命令。`PreToolUse` 可以拒绝或改写参数，改写后重新过 schema 和策略，不能改工具名，也不能代替审批。安全钩子没有写明超时时，超时按拒绝。`SubagentStart` 和 `SubagentStop` 不触发。
- P1-9：项目 `MEMORY.md` 不超过 200 行时全文注入上下文；超过则不注入正文，`memory` 工具要求先合并。写入只追加，索引更新必须带主题路径。用户主题只放在 `~/.ruhui/memory/user/`，不进项目目录。
- P1-10：`sandbox.backend` 支持 `auto`、`path-jail`、`bubblewrap`、`landlock`。Windows 与 macOS 实际后端是 `path-jail`。Linux 上探测到 `bwrap` 时 `execute_command` 用 bubblewrap 包裹，`doctor` 打印实际名称；不能施加的后端退回 `path-jail`，不把路径监禁写成其它沙箱名。
- P1-11：E8 覆盖审批挂起后的 `resume`：`seq` 连续，未回答仍挂起，已成功写入不重复，轨迹里的工具结果保持挂起前那一次。`examples/mcp-echo` 用本地 stdio 服务器可离线复现 MCP 接入。
- 公开预览：`pub.rh.agent` 与子包、`pub.rh.agent.cli` 以 `0.0.1` 打 npm `next` 标签。协议字段不稳定；Windows 沙箱是 `path-jail`。
