# Claude Code 的 PTY 与 Agent SDK 接入调研

调研日期：2026-11-01。本文保留选型时对 Boss Agent 两种候选接入方式的比较。

2026-11-02 更新：Operator 已选择 PTY + hooks。默认 Claude 任务的接入实现见
[ADR-0019](../adr/0019-claude-tasks-via-pty-hooks.md)；本次落地使用现有聊天、审批和提问界面。
下文保留选型时的方案与范围比较，完整网页终端和独立终端托管仍属于后续能力。
本次实现还以真实 Claude 2.1.316 连接本地模拟模型，验证了原生输入、
MessageDisplay、多轮队列及 Stop hook 继续工作的行为；未调用付费模型。
实测边界见[控制面记录](./claude-code-control-surfaces.md)。

结论：以 Hub 和 IM 的聊天、审批、提问为主要入口，优先验证 Agent SDK；需要直接使用 Claude 的终端界面、交互命令和同一终端的本地接管时，选择 PTY。二者都可以提供多轮对话。SDK 仍然驱动 Claude Code 的程序化进程，PTY 才是运行交互式终端界面的方案。

## 证据与适用范围

本文区分四种依据：官方文档和发布源码、本次无模型夹具检查、仓库已有的历史实测，以及待实现的技术设计。夹具通过不代表真实 Claude 的工具、模型或权限模式已经验收通过。

| 对象 | 本次确认的版本或状态 |
|---|---|
| 选型前的 Boss Agent Claude 适配器 | 长驻 `claude -p`，双向 `stream-json`，通过命令 hooks 处理审批和 MCP 表单；默认工厂现已改用 PTY |
| 当前 SDK 依赖 | `packages/agent-claude/package.json` 和当前锁文件中没有 Agent SDK |
| 本次检查的 TypeScript SDK | npm 发布包 `0.3.316`；官方发布说明对应 Claude Code `2.1.316` |
| 仓库真实交互的历史基线 | 研究文件记录 Claude Code `2.1.266`、`2.1.283` 的实测；较新的 `2.1.316` 记录主要验证了不调用模型的元数据查询 |
| 本次动态检查 | 官方 SDK 接一个本地协议夹具，不启动真实 Claude，不发送模型请求；三个检查通过 |
| 本次没有测量 | 真实模型的能力差异、真实手机、长时间审批、真实 TUI 的新输入方案，以及 CPU、内存、延迟基准 |

SDK 版本依据：[官方 0.3.316 发布说明](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.316)。现有实现依据：[ClaudeAdapter](../../packages/agent-claude/src/adapter.ts)、[依赖声明](../../packages/agent-claude/package.json)、[历史实测](./claude-code-control-surfaces.md)。

## 先明确比较的两个层次

PTY 是操作系统提供的伪终端。Claude 认为自己连接着一个真实终端，运行 TUI，接收按键和粘贴，输出带光标移动、颜色和重绘的字节流。`node-pty` 负责进程和终端读写；如果需要网页终端，还要接入 xterm.js 等终端模拟器。[Linux PTY 说明](https://man7.org/linux/man-pages/man7/pty.7.html)、[node-pty](https://github.com/microsoft/node-pty)。

Agent SDK 是官方的程序化控制库。宿主通过消息流、回调和控制方法驱动 Claude Code 子进程，自己提供聊天与审批界面。它包含 Claude Code 的 agent 执行能力，不需要 Boss Agent 自己重写读文件、改文件、命令执行或模型工具循环。[SDK 概览](https://code.claude.com/docs/en/agent-sdk/overview)。

检查 `0.3.316` 发布包发现，SDK 启动参数包含 `--output-format stream-json`、`--input-format stream-json` 和 `--verbose`，设置 `canUseTool` 时增加 `--permission-prompt-tool=stdio`。该版本没有显式传 `-p` 或 `--print`。这描述的是这个版本的实际参数；它仍然没有终端 TUI，不能以是否出现 `-p` 判断两条路线是否等价。

## 能力对照

| 维度 | PTY + hooks | Agent SDK |
|---|---|---|
| 运行形态 | 交互式 `claude`，有终端界面 | 程序化 Claude Code 子进程，界面由 Boss Agent 提供 |
| 多轮上下文 | 同一个终端进程保持上下文 | 流式输入保持同一进程；冷启动按明确的 Session ID 恢复 |
| 原生终端操作 | 可使用原有菜单、快捷键、交互命令；远程设备的键盘和剪贴板仍需适配 | 通过 SDK 方法、消息和可发现命令提供相应功能，不包含终端界面 |
| 文本输出 | 终端字节流；可用 `MessageDisplay` 补充结构化文本批次 | 结构化消息和文本增量 |
| Turn 边界 | 依赖生命周期 hooks；界面静止不能代表 Turn 完成 | 以 SDK 的结果和控制事件为依据 |
| 工具活动 | 用工具 hooks 补充；仅看终端无法完整还原 | 从消息中的工具块及相关事件转换 |
| 审批 | 沿用 `PermissionRequest` hook；保留本地终端提示 | `canUseTool` 等待 Operator 决定 |
| Claude 主动提问 | 原生对话框；现有 hook 回答方式仍需评估 | `AskUserQuestion` 可通过回调得到问题，并回传结构化答案 |
| MCP 表单 | `Elicitation` hook；本地对话框与手机的竞争行为需要处理 | `onElicitation`；未处理请求的原生默认行为也需保留 |
| 长时间审批 | PTY 本身不改变 hook 生命周期；历史实测约 600 秒后 hook 取消，本地提示仍可继续等待 | 官方说明回调可持续等待；真实进程、连接和部署的生命周期仍然限制可用性 |
| Stop | 按键含义随 UI 状态变化，需要验证停止对象 | `interrupt()` 是明确的控制方法 |
| Daemon 重启 | 需要独立 PTY 管理进程或 tmux，才能设计成继续运行 | 直接作为 Daemon 子进程时也没有自动接管保证；保留运行现场同样需要独立会话进程 |
| 接管任意已启动的普通终端 | 不能自动取得既有 PTY 的控制端；已有 tmux pane 等可连接对象需另行适配 | `resume` 恢复记录，不是附着到任意活跃 TUI 的输入端 |
| 对现有 Boss Agent 的改动 | 适配器、hook 事件、输入管理；完整方案另需终端通道、网页和进程托管 | 主要是 Claude 适配器、请求转换和启动配置；可复用现有审批与消息界面 |
| 依赖与平台 | native PTY 模块；构建、终端差异，以及可选的 tmux | SDK、平台原生 Claude 二进制和 peer 依赖；版本配对也需管理 |
| 主要维护成本 | 输入状态、按键协议、多端操作、终端重绘和进程托管 | SDK/CLI 版本兼容、权限语义、取消语义和配置继承 |

表中 SDK 能力参见：[流式输入](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)、[用户输入回调](https://code.claude.com/docs/en/agent-sdk/user-input)、[会话恢复](https://code.claude.com/docs/en/agent-sdk/sessions)。PTY 的 hook 与本地提示行为见[仓库历史实测](./claude-code-control-surfaces.md#21-the-600-s-hook-cap)，不能直接作为 `2.1.316` 的再次验收。

## PTY 的优点

1. **能保留 Claude 原有的终端交互。** Operator 可以看到实际的审批框、计划流程、命令菜单和输入草稿。适合明确希望从网页打开同一个终端工作现场的产品方向。
2. **可复用现有的终端 hooks。** Boss Agent 已有 Session 生命周期、远程审批、提问和 MCP 表单转换，以及本地/远程抢先回答的处理基础，不需要重新从屏幕文案判断是否出现审批。
3. **终端提示能提供另一个回答入口。** 历史实测中，远程 hook 退出或超时后，本地提示仍可回答。要让手机也能继续操作这个入口，需要实际提供终端访问能力。
4. **适用范围较广。** 同一套 PTY 基础设施可以承载其他交互式 CLI；每个 agent 的语义事件仍需要自己的适配器。
5. **可以用官方 hooks 提取聊天事件。** `MessageDisplay` 提供助手文本批次，工具与生命周期 hooks 提供另外的语义信息，降低依赖终端画面解析的程度。[MessageDisplay 文档](https://code.claude.com/docs/en/hooks#messagedisplay)。

## PTY 的缺点与边界

1. **可靠提交文本比写入 stdin 复杂。** 普通回车、粘贴、多行输入、中文输入法和快捷键有不同语义。仓库已经遇到 `tmux send-keys` 粘贴后回车被吞掉的问题。远程文本还可能遇到 Claude 的 `/` 命令或 `!` shell 前缀。必须确认一次提交最终成为一个预期的用户消息。
2. **同一按键在不同界面会执行不同动作。** 官方文档说明 `Esc` 可以中断工作，也可以关闭对话框；在审批提示上会拒绝操作。`Ctrl+C` 也可能清空输入或退出。Stop 不能简单实现为向任何状态的终端发送同一个字符。[交互模式文档](https://code.claude.com/docs/en/interactive-mode)。
3. **手机与本地输入会互相干扰。** 本地已经有半条草稿时，手机提交不能直接接在后面。多个浏览器、tmux 本地客户端和 IM 必须有明确的输入所有权，否则会出现混合草稿、重复提交或在审批界面输入普通任务文本。
4. **PTY 不自带聊天记录和准确状态。** ANSI 重绘、spinner 或光标不是业务事件。去掉颜色码也不能得到可靠的对话记录。需要组合 hooks、必要的 transcript 读取和独立事件日志。
5. **远程审批的 hook 上限依旧存在。** 约 600 秒是旧版本的实测值；换成 PTY 没有消除它。保留屏幕上的提示和保留手机卡片的回答能力是两个问题。
6. **网页终端是一项独立的产品能力。** 需要窗口尺寸、重连、快照、滚屏、背压、移动端输入和终端查询响应。xterm.js 文档明确指出生产者过快会导致缓冲增长或数据丢失，需要流量控制。[xterm.js 背压说明](https://xtermjs.org/docs/guides/flowcontrol/)。
7. **进程托管需要额外设计。** `node-pty` 解决伪终端，不提供 Daemon 重启后的会话接管协议。tmux 可以托管终端，但会增加依赖和服务生命周期；独立管理进程则需要自己实现恢复、身份绑定和清理。[tmux 会话模型](https://github.com/tmux/tmux/wiki/Getting-Started)。
8. **终端运行不等于所有桌面功能都能远程使用。** 图片剪贴板、外部编辑器和本机窗口依赖浏览器与 Node 环境的实际能力。二进制支持哪些平台，也不代表 Boss Agent 已验证了这些平台。

### PTY 的大致技术方案

```mermaid
flowchart TD
    UI["Hub 聊天 / IM / 审批"] --> D["Daemon 与共享 Session 策略"]
    D --> A["ClaudePtyAdapter"]
    A --> B["独立会话管理进程或专用 tmux"]
    B --> P["PTY 中的交互式 claude"]
    P --> H["生命周期 / 工具 / MessageDisplay hooks"]
    H --> D
    P --> R["会话记录补充读取"]
    R --> A
    WEB["Hub 终端视图 / 本地连接"] <--> B
```

**进程和所有权。** Boss Agent 主动创建的 PTY 会话仍然属于 Daemon-origin。不能因为使用了 TUI 就将其按 Terminal-origin 处理，否则会重新引入当前 `submit()` 对原生终端会话的限制。已有的原生终端会话保留其实际来源；PTY 不能凭空控制它们。

**启动。** 新建 `ClaudePtyAdapter`，直接按参数数组启动交互式 `claude`，传入工作目录、Operator 选择的模型/权限模式/推理强度和隔离的 hook 设置。启动时不经过 shell 拼接用户 prompt。以 Session ID 将 PTY、hooks 和 Boss Agent 的记录绑定；第一条消息尽量使用有确认依据的启动参数，后续消息通过专门的输入驱动提交。

**输出与事件。**

| 来源 | 拟转换的 Boss Agent 信息 | 需要处理的问题 |
|---|---|---|
| `SessionStart` / `SessionEnd` | agent 身份与生命周期 | 启动握手、重连和重复上报 |
| `UserPromptSubmit` | 本地或远程消息已经被接受 | 只有确认接受后才提交本地 pending 状态；现有 hook 当前会丢弃 prompt 文本 |
| `MessageDisplay` | `agent.text_delta` 和完整助手消息 | 按 session/turn/message/index 去重；用 `final` 判定消息结束；它的消息 ID 与 transcript ID 不同 |
| `PreToolUse` / `PostToolUse` / 失败事件 | 工具活动 | 使用 agent 自己的工具调用 ID，避免仅按工具名关联 |
| `Stop` / `StopFailure` | Turn 完成与错误 | 助手的一条消息结束不能等同整个 Turn 结束 |
| transcript 或受支持的会话读取 | 标题、模型、最终结果等补充 | 缺失字段保持未知；内部格式需要容错 |
| PTY 原始流 | 实际终端界面 | 不将终端画面存成第二份权威聊天记录 |

`MessageDisplay` 是官方能力，在 Claude Code `2.1.152` 的[更新日志](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)中已有记录，但 Boss Agent 当前没有接入。本次未对真实终端重新验证。它是按完整行批次输出的显示 hook，未必达到 token 级增量；它还会阻塞该批次的显示，因此 hook 只能快速投递到本地队列，不应等待 Hub、手机或模型。

**输入协调。** 聊天模式只在确定的可提交状态注入普通消息；审批和其他原生对话框出现时暂停注入。多个观察端可以读取，实际写入端要有操作权；本地存在草稿时不能覆盖。原生终端交互和聊天提交要明确区分，并对多行、中文、长粘贴、`/` 与 `!` 开头及控制字符单独验证。通过提交 hook 确认文本已被接受，避免超时后自动重发而执行两次。

**审批和控制。** 首阶段复用现有 hook 通道。远程回答与本地回答继续以先到者为准。hook 超时后，旧卡片退役，界面明确展示原生提示是否还能操作。Stop 需要在原生状态下验证；不能将发送 `Esc` 的成功当成 Turn 已停止。

**终端连接和恢复。** 若需要本地接管和 Daemon 重启后保留现场，PTY 由独立会话管理进程或专用 tmux 托管，Daemon 只连接它。保存 session、进程身份和连接信息，恢复时核对同一个 agent。终端重连需要有界快照/滚屏和背压，不能无限缓存重绘。终端尺寸由一个明确的控制端决定；终端查询也需要一个明确的响应者，避免多个浏览器重复回答。

**范围选择。** 若只提供聊天和审批，可以先不做完整网页终端，但此时不能宣称用户能在手机继续操作所有原生菜单。若主要需求是完整终端体验，网页终端、操作权和持久托管应一起计入首个可交付版本。

## Agent SDK 的优点

1. **适合当前的消息与卡片界面。** 能得到文本、工具调用、结果和带 ID 的请求，容易转换成现有 `AgentEvent`，不需要模拟终端键盘。
2. **有原生的提问回答通道。** `AskUserQuestion` 可通过 `canUseTool` 得到问题，再以结构化 `updatedInput` 返回答案，避免把回答包装成工具拒绝消息。[用户输入文档](https://code.claude.com/docs/en/agent-sdk/user-input)。
3. **可以使用等待回调处理审批。** 官方文档说明回调可以持续等待。若审批真正走 SDK 回调通道，可避免把等待本身放在现有命令 hook 的超时范围内；仍需实测超过 600 秒后的真实行为和中断行为。
4. **可以保持常驻多轮。** 用一个长寿命的 `query()` 和流式输入队列即可保持上下文；无需每条消息调用一次 `query()` 并重新加载会话。[流式输入](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)。
5. **控制和恢复接口更清晰。** SDK 提供中断、关闭、配置及会话 ID 恢复，能与 Boss Agent 现有的暖会话、冷恢复和队列策略对应。[会话文档](https://code.claude.com/docs/en/agent-sdk/sessions)。
6. **可复用 Codex 已建立的请求通道。** Boss Agent 已支持 `agent.request`、`answer()`、`handBack()` 和请求撤回，SDK 无需让 Hub 或各 IM Connector 学习 Claude 的协议。[当前 AgentAdapter](../../packages/protocol/src/agent.ts)、[Daemon 请求接入](../../packages/daemon/src/daemon.ts)。

## Agent SDK 的缺点与边界

1. **不包含原生终端界面。** SDK 可以提供很多相同功能，但一个配置回调或方法不等于 Claude 原有的交互菜单。不能将它称为能附着到任意普通终端的完整替代。
2. **配置默认值与直接调用 CLI 存在差异。** 当前 SDK 默认使用较小的 system prompt；迁移现有 CLI 行为应明确使用 `claude_code` preset。当前文档中省略 `settingSources` 会读 CLI 默认的各层配置，这与网上部分旧版说明不同；为迁移验收应显式声明并核对。[system prompt 文档](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts)、[配置继承文档](https://code.claude.com/docs/en/agent-sdk/claude-code-features)。
3. **取消卡片与“不作决定”是一个真实的语义缺口。** `PermissionResult` 主要提供 allow/deny；返回 `null` 只是不写回答，不能表示原生 agent 已接回决策。抛异常会成为协议错误，真实 Claude 如何处理仍需实测。迁移必须明确 `handBack()`，不能暗中把 Operator 的取消转换为拒绝或许可。
4. **原有 hooks 可能先于 SDK 回调处理请求。** 读取用户和项目配置会同时加载已安装的 Boss Agent hooks。若不协调，审批可能继续在 hook 中等待，或者同一动作产生两张卡。应按会话选择一个 Boss Agent 回答通道，同时保留 Operator 的其他 hooks。[权限顺序](https://code.claude.com/docs/en/agent-sdk/permissions)。
5. **进程内等待不是持久化的待办。** Daemon 退出后，一个 Promise 不能从数据库复原。`resume` 可以找回历史，不代表精确接回一个已经消失进程中等待的工具执行。若需要保留等待现场，应使用独立会话进程并设计重连。
6. **依赖增加且需要 SDK/CLI 配对。** SDK 仍需要完整 Claude Code 运行时。指定外部 CLI 路径也不代表包管理器会自动省略平台运行时依赖。必须锁定并验收实际组合，而非仅升级 npm 包。
7. **认证路径需单独核实。** 官方 quickstart 的接入方式是 API 凭据及支持的云提供方，不能仅从本机交互式 CLI 的订阅登录可用，推导 SDK 产品可使用同样的认证入口。当前 gateway、环境和配置应逐项验证。[官方认证配置](https://code.claude.com/docs/en/agent-sdk/quickstart#setup)。

### SDK 的大致技术方案

```mermaid
flowchart TD
    U["Hub / IM"] --> D["Daemon：Session、Turn、审批与事件日志"]
    D --> A["ClaudeSdkAdapter"]
    A --> Q["SDK query + 常驻输入队列"]
    Q --> C["Claude Code 程序化子进程"]
    C --> Q
    Q --> A
    A --> D
    Q --> P["canUseTool / onElicitation"]
    P --> R["agent.request + 等待回答的 Promise"]
    R --> D
    D --> R
```

**适配器边界。** 在 `packages/agent-claude` 实现 `ClaudeSdkAdapter`，继续实现现有 `AgentAdapter`。由 CLI 的适配器工厂选择实际实现，保持 agent kind 为 `claude`。将 SDK 类型、字段和权限回答转换留在适配器内；是否增加实现选择配置，属于后续实现阶段的具体决定。

**会话创建。** 每个 Session 一个常驻 Query 和输入队列。`start()` 等待初始化，`submit()` 按当前队列规则投递消息，遇到 Parked 不越过待回答请求。保留明确的 agent Session ID，冷恢复用 `resume: id`；多 Session 场景不使用“目录里最近的一次会话”替代明确 ID。

下面是配置骨架，不是已接入仓库或可直接替换生产代码的实现：

```typescript
const handle = query({
  prompt: sessionInputQueue,
  options: {
    cwd: spec.cwd,
    pathToClaudeCodeExecutable: configuredClaudeBin,
    env: { ...process.env, ...spec.env },
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    settingSources: ['user', 'project', 'local'],
    includePartialMessages: true,
    persistSession: true,
    ...(spec.resumeSessionId ? { resume: spec.resumeSessionId } : {}),
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.reasoningEffort ? { effort: spec.reasoningEffort } : {}),
    ...(spec.mode ? { permissionMode: spec.mode } : {}),
    canUseTool: awaitOperatorPermissionOrAnswer,
    onElicitation: awaitOperatorForm,
  },
});
```

不设置额外的 allow/deny 规则来强制触发审批。权限模式由 Operator 选择，其余沿用 agent 的配置。`env` 显式合并是为了维持当前进程的环境继承；SDK 接收的自定义环境不能假定具有 `spawn()` 相同的自动合并行为。SDK 的裸 CLI 附加参数不能直接照搬，需检查是否有对应选项以及冲突。

**事件转换。**

| SDK 信息 | 对应 Boss Agent 行为 |
|---|---|
| 初始化、`system/init`、会话 ID | `agent.ready`；同步 agent 实际报告的模型 |
| 部分助手文本 | `agent.text_delta`，仅作进度预览 |
| 完整助手消息和工具块 | `agent.text`、`agent.tool_use`，避免将增量再次写入权威记录 |
| `result` | `agent.turn_completed`，保留失败、中断、成本和耗时的可用字段 |
| `canUseTool` | 普通请求转 Approval；`AskUserQuestion` 转 Clarification |
| `onElicitation` | 转 Elicitation；保持表单字段类型和可表达范围 |
| 回调的取消信号 | 清理等待项并发出 `agent.request_withdrawn` |
| 子进程退出与读流错误 | 明确发出退出/协议错误，不能误报 Turn 成功 |

**审批回路。** 保存 `requestId → resolve/reject/AbortSignal`，发出已有的 `agent.request`，复用审批注册表、提醒、卡片和 first-answer-wins。收到 `answer()` 后严格按 Operator 的决定构建返回值；只在 agent 实际提供且可表达的范围内支持会话级授权，不将它扩大为持久规则。

**控制方法。** SDK 的 `interrupt()` 返回 Promise，而当前 `AgentAdapter.interrupt()` 返回同步布尔值。适配时需要跟踪请求、控制结果与最终 Turn 事件，或明确调整公共控制接口，不能将开始调用 Promise 当成已经停止成功。关闭会话还要等待子进程退出，并有有界的终止与子进程清理策略；浏览器断开只影响观察连接，不应自动关闭 agent。

**提问回路。** 把输入中的问题和选项转换成既有 Clarification。答案按问题文本映射回选项标签或自由文本，并放入 `updatedInput.answers`，同时保留原问题。重复问题文本、多选和其他输入方式需要专门验证映射，不按数组下标盲目返回。

**取消与交还。** 对 Stop/Kill 等 Operator 已明确要求的动作，可使用控制 API 后撤回等待请求。单纯取消卡片时，必须验证 Claude 的原生无回答/错误语义，或者明确说明该动作尚无对应的交还能力。`null` 不作为默认实现。不要增加自动否决或自动许可来掩盖这个缺口。

**hook 协调。** 初期优先保留现有全局与项目设置，按会话识别 SDK 接管的请求，让 Boss Agent 自己的相同权限 hook 不再重复挂起它，将回答交给宿主回调。验证启动身份绑定、hook 与 callback 的调用顺序和重投递。不能为去重直接禁用所有用户 hooks。

**持久化与重启。** 记录 session、turn、消息和请求标识，重复请求按稳定 ID 幂等处理。SDK 只对正在处理中的重复请求提供部分去重，Boss Agent 仍需自己的生命周期记录。若首阶段只支持冷恢复，应明确在 Daemon 重启时停止旧进程并退役旧卡片；如要求不中断正在等待的审批，另加独立会话进程和重连协议。

## 本次无模型检查结果

从 npm 下载官方 `0.3.316` 发布包，在 `.tmp/` 中导入，使用 `spawnClaudeCodeProcess` 将 SDK 接到一个只理解测试协议的 Node 子进程。检查经仓库的 `scripts/test.mjs` 运行，临时协议夹具与下载物在研究结束后删除。

三个检查全部通过：

1. 同一个 SDK 子进程接收三个连续输入，分别完成提问答案、工具拒绝和 MCP 表单回传。检查记录了流式启动参数、请求 ID 和工具调用 ID；这个版本不显式传 `-p`，有回调时使用 stdio 权限通道。
2. 同一个正在处理中的请求重复送达时，只调用一次宿主回调。回调返回 `null` 后没有产生控制回答，也没有凭空产生 Turn 结果。
3. 回调异常被 SDK 写成控制协议错误；模拟 agent 的请求取消会触发回调 `AbortSignal`，中断调用走控制请求。

这些结果确认 SDK 的宿主路由与消息格式，**没有确认**真实 Claude 会在所有权限模式下提供同样的工具、真实模型会提出问题、原生审批可以等待多久，或异常回答最终在 agent 中如何呈现。尤其第三项不能被表述为“抛异常即可完成 handBack”。

## 安装体积与资源判断

读取发布元数据得到：

| npm 包 | `unpackedSize` | 说明 |
|---|---:|---|
| `@anthropic-ai/claude-agent-sdk@0.3.316` | 4,976,758 字节，约 4.75 MiB | 主包；本次下载并检查 |
| `@anthropic-ai/claude-agent-sdk-linux-x64@0.3.316` | 328,262,589 字节，约 313 MiB | Linux x64 平台运行时；只查询元数据，没有下载二进制 |

主包还声明 Anthropic SDK、MCP SDK 和 Zod 的 peer 依赖，平台运行时通过 optional dependencies 选择。上面的数字不包含完整依赖树、包管理器缓存或已有安装的去重，因此不是实际新增磁盘用量。来源：[SDK 包元数据](https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/0.3.316)、[Linux x64 包元数据](https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-linux-x64/0.3.316)。

仓库对旧 SDK 的“99 个包、500 MB”记录是历史安装测量，不能直接当成本版本的精确数据；它提示的运行时体积问题仍然成立。`pathToClaudeCodeExecutable` 可指定已有 CLI，但是否省去另一份安装要看包管理策略，不能仅凭该选项承诺节省空间。

`node-pty` 是 native 模块，需评估适用版本的预构建支持和缺失预构建时的 C++ 构建链；tmux 是另一项可选依赖。两条路线都仍运行完整 Claude Code。没有证据支持“SDK 必然更省内存”或“PTY 必然更快”。应对同一个模型、目录和任务测量首个输出延迟、暖 Turn 延迟、RSS、CPU 和多 Session 并发，不能把官方托管容量建议当成本机实测。[node-pty 构建说明](https://github.com/microsoft/node-pty#building)、[SDK 托管说明](https://code.claude.com/docs/en/agent-sdk/hosting)。

## 对已有 Boss Agent 的接入范围

| 位置 | PTY 路线 | SDK 路线 |
|---|---|---|
| `packages/agent-claude` | PTY 适配器、输入驱动、状态/消息关联和 transcript 补充 | SDK 适配器、消息转换、请求与答案转换 |
| `packages/hook` 与 hook IPC | 增加需要的文本、工具和 Turn 信息；保留现有权限语义 | 主要协调已有 Boss Agent hooks，避免与 SDK 回答重复 |
| `packages/cli/src/start.ts` | 组合新适配器和终端托管连接 | 组合新适配器及 SDK/CLI 版本策略 |
| Daemon / EventLog | 使用共同 Session 策略；增加明确的连接和输入能力记录 | 复用已有带内请求通道，完善取消和重连状态 |
| Hub / web / IM | 聊天事件可复用；完整终端需要新通道和网页界面 | 聊天、审批、提问页面基本可复用，避免泄漏 SDK 类型 |
| 安装与验收文档 | 实现时更新 `SETUP.md` 与手动验收清单，记录终端依赖与验证 | 实现时更新这两个文件，记录依赖、版本和真实回调验收 |

当前 [ADR-0002](../adr/0002-dual-origin-session-ownership.md) 明确选择了无 PTY 架构，若采纳 PTY 应新增 ADR 解释新的取舍。SDK 路线也需要记录由 hook 审批转向宿主回调后发生的语义变化。本次只是调研，没有新增可用配置、CLI 命令、依赖或产品行为。

## 建议的验证顺序与投入

先验证最可能改变选择的事实，再实现完整适配器。

**SDK 验证顺序：**

1. 锁定 SDK/CLI 组合，用当前认证和 gateway 完成初始化与配置对照，确认 system prompt、用户/项目/local 配置、模型与权限模式。
2. 在隔离配置下，用真实 Claude 完成多轮、单选/多选/自由文本提问、审批 allow/deny/可表达的会话授权和 MCP 表单。
3. 将一个真实 SDK 审批保持超过仓库旧 hook 的 600 秒基线，再回答；同时测试 Stop、进程退出、断线和请求重投递。
4. 明确 `handBack()`、重复 hooks 和本地原生会话的边界，不能靠隐式拒绝通过验收。
5. 通过后再比较实际依赖体积、并发内存和暖 Turn 延迟。

**PTY 验证顺序：**

1. 在隔离的 PTY 内启动真实交互式 Claude，观察当前版本的 `MessageDisplay`、生命周期和工具 hooks，确认聊天事件可构造到什么程度。
2. 连续提交多行中文、长粘贴和带特殊前缀的普通消息，确认提交内容、次数和顺序正确；在原生审批框出现时不能混入任务文本。
3. 同时连接本地和网页，制造未提交草稿和竞争回答，验证操作权、远程审批及其超时后的实际入口。
4. 在对话框、模型输出、工具执行和空闲状态分别测试 Stop；不能只验证按键已发送。
5. 验证终端重连、Daemon 重启、托管进程退出、窗口缩放和大输出背压，再决定是否提供完整网页终端。

上述真实 agent 检查会调用模型，属于仓库的 gated 验收范围；本次调研没有执行。已有手机验收不能由协议夹具代替。

投入估算是工程判断，不是实测或交付承诺。假设一位熟悉仓库的工程师，首期限定现有 Linux/macOS 部署和既有聊天界面：

| 范围 | Agent SDK | PTY + hooks |
|---|---|---|
| 验证关键可行性 | 约 1–3 个工程日 | 约 2–4 个工程日 |
| 可使用的首个版本 | 约 1–2 周，包括取消、hook 去重和真实验收 | 约 3–5 周，包括可靠输入、终端访问与恢复 |
| 主要估算变量 | handBack 的原生语义、认证方式、SDK/CLI 配置兼容 | 多端输入和草稿、按键语义、终端托管与移动端能力 |

如果要求两种路线都让任意已经直接启动的原生 `claude` 获得相同的远程输入能力，这些估算不覆盖它。那需要先确认一个真实可用的原生连接入口；恢复同一份 transcript 不能替代这个入口。

## 选择建议

以当前 Boss Agent 的 Hub、IM、审批卡片和统一 agent 事件为主要界面，先做 SDK 的可行性验证，重点解决提问、长期等待和取消语义。它与已有 Codex 带内请求模型更接近，接入范围也较集中。

若目标包含“打开同一个原生 Claude 终端、使用其菜单和快捷键、本地接管继续操作”，PTY + hooks 更符合目标。采用它时，应把输入协调、终端访问和进程托管作为方案的一部分，而不只实现 `spawn()`。

两种适配器可以在既有 `AgentAdapter` 下共用上层策略，但同一个活跃 Claude Session 必须有明确的进程和输入所有权。不能让一个 PTY agent 与另一个 SDK agent 同时恢复、写入同一会话来制造多端接管。
