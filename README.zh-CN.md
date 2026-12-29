<div align="center">

[English](./README.md) · **简体中文**

<img src="./packages/hub/web/favicon.svg" alt="Boss Agent" width="128" height="128" />

# Boss Agent

**把你所有机器上的编程智能体，收进一个聊天框**

[![CI](https://github.com/xqly/boss-agent-oss/actions/workflows/ci.yml/badge.svg)](https://github.com/xqly/boss-agent-oss/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-22c55e)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-5fa04e?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-9-f69220?logo=pnpm&logoColor=white)](https://pnpm.io)
[![Agents](https://img.shields.io/badge/agents-Claude%20Code%20%C2%B7%20Codex-d97757)](#简介)
[![Chat](https://img.shields.io/badge/chat-Telegram%20%C2%B7%20Feishu%2FLark%20%C2%B7%20DingTalk-0ea5e9)](#简介)

[快速开始](#快速开始) · [指南](./docs/guide.md) · [安装配置](./SETUP.md) · [架构](./ARCHITECTURE.md) · [设计决策](./docs/adr/) · [路线图](./ROADMAP.md)

</div>

---

## 简介

Boss Agent 把你机器上的 Claude Code 和 Codex 接到 Telegram、飞书/Lark 或钉钉的聊天机器人上，也接到一个网页上。你可以在手机上发起任务，回答它们提出的请示和问题，并在它们干完后收到结果，包括你自己在终端里启动、然后走开了的那些。

它解决的正是别的工具都没做对的那件事：**分清智能体是已经干完了，还是在等你。** Boss Agent 依据智能体自己的 hook 和轮次边界来判断，而不是猜它输出的文字；在你回答之前，智能体会一直停着等你。

```text
⏸️ 新请示 · app/7f3a91
Bash
┌──────────────────────────┐
│ rm -rf build             │
└──────────────────────────┘
[✅ 批准一次] [⛔ 驳回]
[🔓 实习期内都批准]
[🔍 展开]

❓ 向你提问 · app/7f3a91
▶️ 缩进
你喜欢用制表符还是空格？
[制表符] [空格]
[🚫 跳过]

✅ 完成 · app/7f3a91 · 1分12秒 · $0.14
给 client.ts 加上了重试封装，
并更新了 3 个测试。
```

- **机器上的每个智能体** —— 全局装一次 hook，之后你在任何目录启动的 Claude Code 或 Codex 都会自报家门、转发请示，并汇报做了什么。Boss Agent 自己启动的任务在启动时直接带上 hook，不往磁盘写任何东西。
- **请示会等你** —— 三种回答：批准一次、驳回、实习期内都批准；只有“是/否”两个选项，会让人习惯性地一路点批准。你点之前，实习生一直等着；你一点，它马上接着干。Boss Agent 从不替你回答（[ADR-0011](./docs/adr/0011-boss-agent-makes-no-decisions.md)）。
- **问题和表单** —— 智能体自己提的问题会带着它给的选项，变成按钮发给你；MCP 服务器的表单逐个字段发给你，你的回答会按服务器自己的格式填回去。
- **发起、跟进、叫停任务** —— 发一条消息就开始干活，用 Claude Code 或 Codex，在你选的项目和模式下运行。你可以看着它一步步调用工具，用 `/stop` 叫停，或者再给它发消息。在总部网页上，`/btw` 可以在“顺便问”里打听一个任务的情况，而不打断它（[ADR-0027](./docs/adr/0027-btw-opens-a-side-chat-a-fork-of-the-task.md)）。
- **靠得住的状态** —— 每个实习生要么在工作中、待命、等你拍板，要么已离岗，并说明停下的原因：出错、崩溃、被叫停、实习结束或失联。活儿告一段落时，消息里直接带着结果。
- **所有机器，一个机器人、一个网页** —— 总部（HQ）给每个用户一个机器人和一个网页，用来管理自己所有的 Leader。每台 Leader 主动连向总部，所以只有总部需要能被访问到；每个用户只看得到自己的 Leader（[ADR-0012](./docs/adr/0012-users-own-nodes.md)、[ADR-0015](./docs/adr/0015-hub-owns-messaging-for-bound-nodes.md)）。
- **只提方案的秘书** —— 告诉总部你想做什么。秘书（使用 DeepSeek 的 API）会把它拆成分布在各台 Leader 和各个项目上的步骤，放进一个方案；在你按下“开始”之前，什么都不会动（[ADR-0032](./docs/adr/0032-the-assistant-runs-in-the-hub.md)）。
- **网页上还有** —— 待办、每条消息都标明类型并可按类型开关、服务器详情、每台 Linux Leader 上关掉网页也继续运行的终端，以及一个显示同一网页、不经 Google 推送服务也能发通知的 Android 应用（从总部或仓库的 Releases 下载，在应用内更新）。
- **五种语言** —— English、简体中文、繁體中文、日本語和한국어，覆盖机器人、网页和推送通知。

> [!IMPORTANT]
> **你的机器人和总部账号能批准智能体的任何请求。** 总部的登录还能在该用户的每台 Leader 上打开 shell，除非那台 Leader 设置了 `"shells": false`。请在每个机器人上绑定你自己的 ID：绑定之前，启动后 15 分钟内第一个给它发消息的人就会认领它。部署前请先阅读[安全模型](./ARCHITECTURE.md#5-security-model)。

> [!NOTE]
> 有两个限制来自智能体本身，而不是 Boss Agent。Claude Code 会在大约十分钟后取消挂起的权限 hook：Boss Agent 启动的任务会给自己的 hook 七天时间，但你在终端里启动的实习生仍是十分钟，超时后它屏幕上的提示依然可用（[实测结果](./docs/research/claude-code-control-surfaces.md#21-the-600-s-hook-cap)）。Codex 没有“一条指令完成”的事件，所以在终端里启动的 Codex 实习生会报告它何时开始、要批准什么、何时结束，但不会报告每条指令何时完成。

### 谁是谁

Boss Agent 用一间办公室来称呼各个角色（[ADR-0034](./docs/adr/0034-the-boss-reads-an-office.md)）：

| 称呼 | 是什么 |
| --- | --- |
| **老板** | 你。 |
| **Leader** | 一台运行 Boss Agent 的机器，连同它上面的智能体。 |
| **实习生** | 一个正在运行的智能体：一个 Claude Code 或 Codex 会话。 |
| **项目** | Leader 上用来启动任务的一个文件夹。 |
| **工位** | Leader 上掌管运行中智能体的服务，所以重启 Leader 或总部时，它们照常运行。 |
| **总部（HQ）** | 可选：一台服务器，用一个机器人和一个网页管理你所有的 Leader。 |
| **秘书** | 总部上的一个模型，在你的各台 Leader 之间规划工作并提出方案。 |

命令和配置沿用早先的名字（`node`、`session`、`hub`）。完整的词汇表见 [CONTEXT.md](./CONTEXT.md)。

## 为什么做它

Claude Code 自带官方的 **Remote Control** 功能，做的就是最直接的那一版。但出于厂商的既定政策，一大类用户用不了它：自定义 `ANTHROPIC_BASE_URL` 会被直接排除（v2.1.196 起相关支持被*移除*），不支持 API key 认证，`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` 会关掉它依赖的功能开关；Bedrock、Vertex、Foundry 以及所有经过 LLM 网关的部署也都用不了。它没有公开 API，没有 webhook，也没有可自建的中继。

所以 Boss Agent 是为网关、API key 和企业代理用户做的，也服务 Codex 用户。它建立在区分**待命**和**等你拍板**这件事上，而同类项目都还没解决这个问题。它完全自托管：你的对话记录和令牌都留在你自己的机器上，它也从不夹在智能体和模型之间。完整的论证见 [ARCHITECTURE.md §1](./ARCHITECTURE.md#1-why-this-exists)，同类项目见 [landscape.md](./docs/research/landscape.md)。

## 快速开始

### 环境要求

- Linux 或 macOS。安装脚本支持 x64 或 ARM64 上的 Ubuntu 和 Debian（包括启用了 systemd 的 WSL2），以及装有 Homebrew 和 Command Line Tools 的 macOS。
- Node.js 20 或更高版本和 pnpm 9；在 `node-pty` 没有预编译包的平台上，还需要本地编译工具。系统里的 Node.js 和 pnpm 缺失或版本太旧时，安装脚本会自带。
- Claude Code、Codex，或两者都装。在总部网页上每台 Leader 的“智能体”页里安装，登录由你来做。
- 聊天应用的机器人：Telegram 的 bot token、飞书/Lark 的自建应用，或钉钉的企业内部机器人。使用总部时，机器人归总部。

### 多台机器，使用总部

在要运行总部的机器上：

```bash
git clone https://github.com/xqly/boss-agent-oss.git boss-agent && cd boss-agent
bash scripts/install.sh --role hub --public-url https://hub.example.com
```

给它一个已经能访问到这台机器的 HTTPS 地址，或者使用安装脚本自带的 TLS 选项。安装脚本会准备好工具链和服务，并显示一次管理员密码。然后在总部网页上：

1. 以 `admin` 登录，为你自己创建一个账号。管理员只管账号，不操控任何 Leader。
2. 用你自己的账号登录，在 **Leader 管理 → 添加 Leader** 里拿到工牌和一条短命令。在另一台机器上运行命令，它问的时候把工牌粘贴进去。
3. 在 **消息渠道** 里连接你的机器人：选择飞书、Telegram 或钉钉，按页面上的指引操作。
4. 在每台 Leader 的 **智能体** 页里安装 Claude Code 或 Codex 并登录，然后在那台 Leader 上运行 `boss doctor`：它会列出还需要你做的事。

支持的平台、TLS 选项，以及确认安装成功的检查，见 [SETUP.md](./SETUP.md#automatic-installation-and-updates)。

### 单台机器，从源码安装

1. **构建**，并给命令行起个短名字：

   ```bash
   git clone https://github.com/xqly/boss-agent-oss.git boss-agent && cd boss-agent
   pnpm install && pnpm build
   alias boss="node $PWD/packages/cli/dist/main.js"   # 用安装脚本安装时，boss 已经在 PATH 里
   ```

2. 为你的第一个项目**生成配置**。用飞书或钉钉时，加上 `--connector feishu` 或 `--connector dingtalk`，并用它打印出的步骤代替第 3 步和第 5 步。

   ```bash
   boss init --cwd ~/code/app
   ```

3. 用 [@BotFather](https://t.me/BotFather)（`/newbot`）**创建机器人**，并保存它的 token：

   ```bash
   install -m 600 /dev/stdin ~/.boss/telegram.token <<< 'PASTE_TOKEN_HERE'
   ```

4. 以服务方式**启动**，再运行它打印出的 systemd 或 launchd 命令。在 Linux 上，`loginctl enable-linger $USER` 能让它在你退出登录后继续运行。

   ```bash
   boss service --install
   ```

5. **绑定你自己。** 在私聊里给机器人发 `/start`，它会回复你的 Telegram 数字 ID：把它写进 `~/.boss/config.json` 的 `connector.operatorId`，然后用 `pnpm run restart leader` 重启 Leader。

6. **转发你自己启动的智能体**，然后检查一遍：

   ```bash
   boss observe --install-hooks
   boss doctor
   ```

每一步的解释见[指南](./docs/guide.md#install)；用真手机、卡片和真实任务做的检查见 [SETUP.md](./SETUP.md)。

### 使用

**直接打字。** 一条普通消息就会开始一个新任务：设置了默认项目时在默认项目里开始，只有一个项目时直接开始，否则先发来一张项目卡片让你一键选择。之后的一切都在它发回来的卡片上完成。

| 命令 | 作用 |
| --- | --- |
| `/new [project] [message]` | 在指定项目里开始任务；在消息前加 `--codex`、`--plan` 或 `--mode <mode>` 可以选择智能体和模式 |
| `/status` | 哪些实习生在工作，包括你终端里的 |
| `/pending` | 等你拍板的请示、问题和计划 |
| `/approve <id>` · `/deny <id> [reason]` | 不用按钮，直接决定 |
| `/answer <id> [words]` | 用你自己的话回答问题 |
| `/stop [intern]` · `/kill [intern]` | 叫停实习生正在做的事 · 辞退它 |
| `/continue <intern> <message>` | 给任务再发一条消息 |
| `/help` | 在聊天里列出所有命令 |

完整的命令列表见[指南](./docs/guide.md#using-it)。在总部，网页上的 **帮助** 用每种语言讲了同样的内容。

## 工作原理

```text
┌─ your machine ──────────────────────────────────────────────┐
│  Daemon                                                     │
│    SessionManager ── warm pool, eviction, parking           │
│    AgentAdapter   ── claude PTY + hooks · codex app-server  │
│    EventLog       ── SQLite, the source of truth            │
│  ══ Control Protocol ═══ (no IM vocabulary above this line) │
│    Connector      ── rendering, buttons, chunking           │
│       │ unix socket            │ getUpdates / sendMessage   │
│    hook ◄── spawned by the agent when it needs permission   │
└───────────────────────────────┼─────────────────────────────┘
                                ▼  Telegram
```

hook 和 Daemon 刻意做成两个独立的进程：**发出消息和让智能体等待，发生在不同的地方。** 这种分离就是整个设计。每条消息都起一个 `claude -p` 的项目，没有一个活着的进程能把请求挂起，所以这类项目只能用 `bypassPermissions`。

Claude 任务运行在交互式 PTY 里，通过 hook 汇报（[ADR-0019](./docs/adr/0019-claude-tasks-via-pty-hooks.md)）；Codex 任务通过它的 app-server 运行（[ADR-0007](./docs/adr/0007-codex-via-app-server.md)）。使用总部时，每台 Leader 保持这个结构，并连向托管机器人和网页的总部（[ADR-0015](./docs/adr/0015-hub-owns-messaging-for-bound-nodes.md)）。Daemon 里没有任何聊天平台的词汇，也没有任何智能体的通信格式；一旦出现，`scripts/check-seam.sh` 就会让构建失败（[ADR-0001](./docs/adr/0001-control-protocol-connector-seam.md)）。

| 包 | 是什么 |
| --- | --- |
| `protocol` | 控制协议（Control Protocol）：Daemon 使用的词汇，不含任何聊天平台的用语 |
| `daemon` | 会话、挂起、事件日志（EventLog）和 hook 套接字 |
| `agent-claude` · `agent-codex` | 智能体适配器：Claude Code 通过 PTY 和 hook，Codex 通过它的 app-server |
| `hook` | 智能体需要权限决定时启动的进程，它在 Daemon 的套接字上等待 |
| `connector-common` · `connector-telegram` · `connector-feishu` · `connector-dingtalk` | 各聊天平台的渲染 |
| `hub` | 总部：Client API、Leader 连接和网页 |
| `assistant` | 秘书的模型循环 |
| `i18n` | 老板读到的每一个字，每种语言一份词条 |
| `cli` | `boss` 命令 |

这些包都在 `packages/` 里；Android 应用在 `apps/android/` 里。

## 文档

以下文档都是英文的。

| 文档 | 内容 |
| --- | --- |
| [指南](./docs/guide.md) | 每个功能的细节、手动安装、总部和秘书、聊天命令、配置、语言、安全和测试套件 |
| [安装配置](./SETUP.md) | 逐步的操作流程：工具链、构建和测试、Leader、总部、秘书和更新，以及每个配置项、`BOSS_*` 变量和 `~/.boss` 下的文件 |
| [架构](./ARCHITECTURE.md) | 为什么做它、技术栈、一条请示怎么流转、安全模型和暂缓的工作 |
| [词汇表](./CONTEXT.md) | Boss Agent 使用的词，以及它刻意避开的词 |
| [设计决策](./docs/adr/) | 架构决策记录，每个决策一篇 |
| [调研](./docs/research/) | 对 Claude Code、Codex 和各聊天平台行为的实测，以及同类项目的概况 |
| [总部 API](./docs/hub-api.md) | 网页使用的 Client API，也是手机应用的接口约定 |
| [产品](./PRODUCT.md) · [设计](./DESIGN.md) | 为谁而做和产品原则；网页的设计系统 |
| [路线图](./ROADMAP.md) | 按阶段列出做了什么，以及尚存的风险 |
| [参考项目](./docs/references.md) | Boss Agent 借鉴过的外部项目，以及从中采纳或避开了什么 |

## 开发

```bash
pnpm install
pnpm build          # tsc 项目引用构建
pnpm test           # 先构建，再运行测试（node:test）
pnpm lint           # ESLint，含 scripts/ 里本仓库自己的规则
pnpm check          # 接缝检查、lint，然后运行测试
pnpm i18n:check     # 对照 en.json 检查每一份翻译
```

门控测试套件会驱动真实的智能体程序、消耗真实的 token，所以只在明确要求时运行。每次升级 Claude Code 或 Codex 之后都要跑一遍：[SETUP.md](./SETUP.md#the-gated-suites) 列出了这些套件，[指南](./docs/guide.md#development)说明了每个套件验证什么。

## 参与贡献

每一次改动都遵守 [AGENTS.md](./AGENTS.md) 里的规则：什么该写测试、所有语言在同一次改动里一起更新，以及让 [SETUP.md](./SETUP.md) 始终准确。

**新增一种语言只需要一个文件。** 把 `packages/i18n/locales/en.json` 复制为 `<tag>.json`（比如 `fr-FR.json`），翻译其中的值，然后运行 `pnpm build && pnpm i18n:check`，直到通过为止。细节见[指南](./docs/guide.md#languages)。

## 致谢

Boss Agent 从许多项目中学到了东西，既有正面的榜样，也有反面的教训。[docs/references.md](./docs/references.md) 列出了每一个项目，以及 Boss Agent 从中采纳或避开了什么。网页的外观参照了 [Paperclip](https://github.com/paperclipai/paperclip)，图标来自 [Lucide](https://lucide.dev)，采用 ISC 许可证。

## 许可证

[MIT](./LICENSE)
