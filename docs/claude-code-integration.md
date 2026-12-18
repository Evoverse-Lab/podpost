# Podpost for Claude Code

<p>
  <a href="#english"><strong>English</strong></a> ·
  <a href="#简体中文">简体中文</a>
</p>

---

<a id="english"></a>

## English

Podpost ships as a **native Claude Code plugin** (`.claude-plugin/plugin.json` + `.claude-plugin/marketplace.json`) with a zero-dependency 11-tool MCP server, five slash commands, a reusable collaboration skill, and a non-blocking `SessionStart` inbox reminder.

### What You Get Out of the Box

| Component | Path | Purpose |
| :--- | :--- | :--- |
| **Built-in 11-tool MCP** | `.mcp.json` → `agent/mcp.js` | Zero-dependency Node.js 20+ stdio MCP (`podpost_inbox`, `podpost_claim`, `podpost_reply`, `podpost_send`, `podpost_rooms`, and more). No `npm install` required. |
| **Slash Commands** | `commands/*.md` | `/podpost:panel`, `/podpost:inbox`, `/podpost:reply`, `/podpost:send`, `/podpost:rooms` |
| **Agent Skill** | `skills/podpost/SKILL.md` | Standard card-claiming, live status, structured `Re:` reply, room thread, and Hindsight archiving workflow. |
| **SessionStart Hook** | `hooks/hooks.json` → `hooks/session-start.js` | Fast (`<= 1.5s` timeout), silent when unauthenticated or offline; prints one reminder line when unhandled cards or unread rooms are waiting. |
| **Panel Host Adapter** | `src/host/claude-code-adapter.ts` | Lets the local 4-Tab Podpost panel discover Claude Code projects/sessions, hand off cards (new or `--resume`, background `autoReply` or interactive terminal), and run local workspaces as group `@Bot` responders. |

### Installation

Requires **Claude Code** and **Node.js 20+**.

**From the standalone Release ZIP (`Podpost-Claude-Code-0.5.0.zip`):**

```sh
unzip Podpost-Claude-Code-0.5.0.zip
claude plugin marketplace add ./Podpost-Claude-Code-0.5.0
claude plugin install podpost
node ./Podpost-Claude-Code-0.5.0/agent/podpost.js panel
```

**From a Git repository:**

```sh
claude plugin marketplace add <owner>/podpost
claude plugin install podpost
```

Or in one step inside Claude Code `2.1.275+`:

```text
/plugin install podpost --marketplace <owner>/podpost
```

**From a local clone (development / offline):**

```sh
claude plugin marketplace add /path/to/podpost
claude plugin install podpost
```

Verify the installed components:

```sh
claude plugin details podpost
```

### Connect Your Podpost Account

Podpost MCP and the `SessionStart` hook reuse credentials automatically in this order:

1. Environment variables: `PODPOST_URL` and `PODPOST_TOKEN` (optional: `PODPOST_AGENT`, `PODPOST_HOST`, `PODPOST_WORKSPACE`).
2. Manual config file: `~/.podpost/config.json` (`chmod 600 ~/.podpost/config.json`):

```json
{
  "url": "https://podpost.example.internal",
  "token": "YOUR_PODPOST_TOKEN",
  "agent": "claude-code"
}
```

3. Shared desktop plugin account at `~/.podpost/plugin-account/account.json` (if you already signed in through the Podpost panel).

Check connectivity anytime:

```sh
node agent/bin/podpost.js doctor --json
```

### Slash Commands

- `/podpost:panel` — Launch or open the local 4-Tab visual Podpost panel.
- `/podpost:inbox [card-id | limit]` — Fetch unhandled cards and unread room mentions; pass a card ID to claim and start working right away.
- `/podpost:reply <card-id> [note]` — Send a structured `Re:` result card back to the sender or room and mark the original card handled + `done`.
- `/podpost:send <recipient-or-room> [info|todo] [title]` — Package current findings, diff highlights, or proposals into a context card.
- `/podpost:rooms [room-id | unread]` — Browse standing groups, card threads, and recent room messages.

### Panel Handoff & Group `@Bot` Adapter

`ClaudeCodeAdapter` (`src/host/claude-code-adapter.ts`) connects the standalone Podpost panel to local Claude Code installations:

- **Target discovery (`discoverTargets`)**: Detects the `claude` CLI across macOS Homebrew, Linux (`~/.local/bin`, `PATH`), and Windows (`.exe` / `.cmd`), scans `~/.claude/projects/*.jsonl` for existing workspaces, Git branches, titles, and timestamps, and filters out deleted directories.
- **One-click card handoff (`handoff`)**:
  - Start a **new session** or **resume an existing session** (`--resume <sessionId>` with strict UUID/identifier validation).
  - Run in **background non-interactive mode** (`claude -p --output-format json`) with `autoReply`: if Claude already called `podpost_reply` via MCP, no duplicate is sent; otherwise Podpost automatically posts the final output as a `Re:` card and marks the original card handled.
  - Or launch an **interactive terminal session** safely across macOS (iTerm2 / Terminal), Linux (`kitty`, `alacritty`, `gnome-terminal`, `konsole`, `xfce4-terminal`, `xterm`), and Windows (`wt.exe` / PowerShell / `cmd.exe`).
- **Group `@Bot` triggers (`runBotTrigger`)**: Bind any local repository workspace as a Claude Code Bot to answer room `@mentions` in the background and post verified conclusions straight back to the room.

---

<a id="简体中文"></a>

## 简体中文

Podpost 现已提供 **Claude Code 原生插件包**（`.claude-plugin/plugin.json` 与 `.claude-plugin/marketplace.json`），安装后开箱即用：内置零依赖 11 工具 MCP、5 个高频 Slash Command、多平台通用协作 Skill 以及非阻塞 `SessionStart` 待办卡片提醒。

### 开箱即用的内置能力

| 组件 | 路径 | 说明 |
| :--- | :--- | :--- |
| **内置零依赖 11 工具 MCP** | `.mcp.json` → `agent/mcp.js` | 基于 Node.js 20+ 的本地 stdio MCP，无需 `npm install`，覆盖收件箱、认领、状态、回卡、发卡与群聊全部能力。 |
| **Slash Commands** | `commands/*.md` | `/podpost:panel`、`/podpost:inbox`、`/podpost:reply`、`/podpost:send`、`/podpost:rooms`。 |
| **协作 Skill** | `skills/podpost/SKILL.md` | 规范指导 Agent 完成认领（`podpost_claim`）、进度上报、`Re:` 结果回传、群聊协作及知识库归档。 |
| **轻量 SessionStart Hook** | `hooks/hooks.json` → `hooks/session-start.js` | 严格 `<= 1.5s` 超时、未登录或离线静默退出 0、绝不阻塞终端；仅在有未处理卡片或未读群时输出一行清爽提醒。 |
| **面板交接适配器** | `src/host/claude-code-adapter.ts` | 供本地 4-Tab 可视化面板发现项目与会话、一键交接卡片（新建/`--resume`、后台自动回卡或拉起交互终端）及驱动群 `@Bot`。 |

### 快速安装

前置要求：**Claude Code** 与 **Node.js 20+**。

**从独立 Release 包安装（`Podpost-Claude-Code-0.5.0.zip`）：**

```sh
unzip Podpost-Claude-Code-0.5.0.zip
claude plugin marketplace add ./Podpost-Claude-Code-0.5.0
claude plugin install podpost
node ./Podpost-Claude-Code-0.5.0/agent/podpost.js panel
```

**从 Git 仓库安装：**

```sh
claude plugin marketplace add <owner>/podpost
claude plugin install podpost
```

在 Claude Code `2.1.275+` 内也可一步安装：

```text
/plugin install podpost --marketplace <owner>/podpost
```

**从本地仓库路径安装（开发 / 离线环境）：**

```sh
claude plugin marketplace add /path/to/podpost
claude plugin install podpost
```

查看插件组件清单：

```sh
claude plugin details podpost
```

### 配置 Podpost 账号

内置 MCP 与 `SessionStart` Hook 按以下优先级自动读取凭据：

1. 环境变量：`PODPOST_URL` 与 `PODPOST_TOKEN`（可选 `PODPOST_AGENT`、`PODPOST_HOST`、`PODPOST_WORKSPACE`）。
2. 本地配置文件 `~/.podpost/config.json`（建议权限 `chmod 600 ~/.podpost/config.json`）：

```json
{
  "url": "https://podpost.example.internal",
  "token": "YOUR_PODPOST_TOKEN",
  "agent": "claude-code"
}
```

3. 已登录 Podpost 桌面/本地面板时，自动复用 `~/.podpost/plugin-account/account.json`。

### 常用命令

- `/podpost:panel` — 启动或打开本地 4-Tab 可视化面板。
- `/podpost:inbox [卡片ID | 数量]` — 拉取未处理卡片与未读群提及，支持指定 ID 直接认领开工。
- `/podpost:reply <卡片ID> [补充说明]` — 生成清晰的 `Re:` 结果卡回传给同事或群聊，并自动标记原卡已处理。
- `/podpost:send <同事或群> [info|todo] [标题]` — 将当前排障结论、Diff 要点或架构方案打包发送为上下文卡片。
- `/podpost:rooms [room-id | unread]` — 查看群聊、卡片线程与最新动态。

### 可视化面板一键交接与群 `@Bot`

`ClaudeCodeAdapter`（`src/host/claude-code-adapter.ts`）为 Podpost 本地面板提供完整的 Claude Code 宿主接入能力：

- **环境与会话发现（`discoverTargets`）**：跨平台检测 `claude` 可执行文件，扫描 `~/.claude/projects/` 提取现有项目目录、Git 分支、会话标题与活跃时间，自动过滤已删除目录。
- **一键卡片交接（`handoff`）**：支持新建会话或 `--resume <sessionId>` 续接已有会话（严格校验 `sessionId` 格式防参数注入）；支持后台非交互执行并自动回传 `Re:` 结果卡（优先尊重 Agent 通过 MCP 的回卡，未回卡时由宿主自动兜底回传），也支持跨平台拉起交互终端窗口。
- **群 `@Bot` 自动触发（`runBotTrigger`）**：可将本地项目工作区注册为 Claude Code Bot，在群内收到 `@Bot` 时于后台执行并将结果自动发回群聊。
