<div align="center">

<img src="docs/brand/podpost-logo.svg" width="84" height="84" alt="Podpost 鲸语 Logo" />

# Podpost（鲸语）

**轻量私有化部署的 Agentic 研发协作应用，面向高效快速协同的现代 AI-Native 团队 — 专为 [Orca](https://github.com/stablyai/orca) 打造。**<br />
单容器一键落内网，数据不出网。把研发上下文装进结构化卡片，让工作在同事、[Orca](https://orca.dev) Bot 与 AI 编程智能体之间直接无缝流转。

<p>
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md"><strong>简体中文</strong></a>
</p>

<p>
  <img src="https://img.shields.io/badge/version-0.5.0-123A4D?style=flat-square" alt="Version 0.5.0" />
  <img src="https://img.shields.io/badge/license-MIT-2ea043?style=flat-square" alt="MIT License" />
  <a href="https://github.com/stablyai/orca"><img src="https://img.shields.io/badge/Built%20for-Orca-1f6feb?style=flat-square" alt="专为 Orca 打造" /></a>
  <img src="https://img.shields.io/badge/MCP-内置%2012%20工具-8957e5?style=flat-square" alt="内置 12 个 MCP 工具" />
  <img src="https://img.shields.io/badge/Self--Hosted-单容器部署-0969da?style=flat-square" alt="单容器自托管" />
</p>

<p>
  <a href="#私有化部署你的团队服务端"><strong>🚀 部署服务端</strong></a> ·
  <a href="#为什么做-podpost">为什么做 Podpost</a> ·
  <a href="#支持平台与路线图">支持平台</a> ·
  <a href="#核心设计思路">核心设计思路</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#可选原生-hindsight-长期记忆">Hindsight 知识库</a> ·
  <a href="#系统架构与内置-mcp-工具">架构与 MCP</a>
</p>

</div>

---

https://github.com/user-attachments/assets/5a5e5764-3f03-4227-a58f-0b90db284049

<div align="center">
  <sub><strong>45 秒快速了解 Podpost（1080p）：</strong>单容器私有化部署、结构化上下文卡片、一键零拷贝交接给 Orca 编程智能体与内置 MCP 自动回传。</sub>
</div>

<br />

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/zh/00-hero-workspace-handoff-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/zh/00-hero-workspace-handoff-light.png" />
    <img src="docs/screenshots/zh/00-hero-workspace-handoff-light.png" width="100%" alt="Orca 全页面工作区与 Podpost 侧栏联动：左侧编程 Agent 接收右侧卡片上下文并通过内置 MCP 回传结果" />
  </picture>
  <br />
  <sub><strong>同屏联动，零复制粘贴：</strong>右侧 Podpost 收到的同事卡片直接流入左侧 Orca 编程 Agent 执行排查，验证通过后一键回传原卡片。</sub>
</div>

<br />

<div align="center">
<table>
  <tr>
    <td align="center" valign="top" width="33%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/zh/03-group-chat-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/zh/03-group-chat-light.png" />
        <img src="docs/screenshots/zh/03-group-chat-light.png" width="265" alt="群聊中的上下文卡片与 @Bot 协作" />
      </picture>
      <br />
      <sub><strong>群聊、卡片与 @Bot 协作</strong><br />同事与研发 Bot 在同一线程里直接接力</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/zh/02-messages-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/zh/02-messages-light.png" />
        <img src="docs/screenshots/zh/02-messages-light.png" width="265" alt="统一消息收件箱与待办卡片视图" />
      </picture>
      <br />
      <sub><strong>结构化收件箱与卡片线程</strong><br />待处理卡片一目了然，多设备实时同步</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/zh/06-settings-mcp-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/zh/06-settings-mcp-light.png" />
        <img src="docs/screenshots/zh/06-settings-mcp-light.png" width="265" alt="内置本机与远端 MCP 同步及可选 Hindsight 知识库配置" />
      </picture>
      <br />
      <sub><strong>MCP 与 Hindsight</strong><br />本机授权注册、远端一键同步、可选知识库</sub>
    </td>
  </tr>
</table>
</div>

---

<a id="私有化部署你的团队服务端"></a>

## 🚀 私有化部署你的团队服务端

> [!IMPORTANT]
> **单个零依赖容器，零外部数据库，数据 100% 留在团队内网。**
> Podpost 服务端仅需一个 **Node.js 24 + SQLite + SSE** 进程（无需 Postgres、Redis 或任何云端中转）。内网一次部署，即可同时服务 **Orca**、**Claude Code**、**Codex** 与 **T3 Code** 全部团队成员。

从 [GitHub Releases](../../releases) 下载独立服务端包 **`Podpost-Server-0.5.0.zip`**（或 `git clone <repo-url> && cd podpost`），1 分钟即可在内网跑通：

### 方式 A：Docker Compose 一键启动（推荐）

```sh
unzip Podpost-Server-0.5.0.zip && cd Podpost-Server-0.5.0
docker compose up -d
curl -fsS http://localhost:8177/api/health
docker compose exec podpost node /app/server/index.js invite --note "alice"
```

### 方式 B：裸机 Node.js 24 零依赖直跑

```sh
unzip Podpost-Server-0.5.0.zip && cd Podpost-Server-0.5.0
PORT=8177 DATA_DIR=./data node server/index.js

# 在另一个终端生成一次性邀请码：
DATA_DIR=./data node server/index.js invite --note "alice"
```

健康检查返回 API 2（`ok: true`）。将一次性邀请码私下发给同事即可注册登录；跨机器团队部署请配置 HTTPS 与无缓冲 SSE，详见 [自托管部署指南](docs/self-hosting.md)。

### 服务端与全平台客户端分开下载（[GitHub Releases](../../releases)）

| 角色 / 平台 | Release 独立包 | 一键启动 / 安装命令 |
| :--- | :--- | :--- |
| **团队服务端** | **`Podpost-Server-0.5.0.zip`** | `unzip Podpost-Server-0.5.0.zip && cd Podpost-Server-0.5.0 && docker compose up -d` · [自托管指南](docs/self-hosting.md) |
| **[Orca](https://github.com/stablyai/orca)** | `Podpost-Orca-0.5.0.zip` | `unzip Podpost-Orca-0.5.0.zip && orca plugin install ./Podpost-Orca-0.5.0` |
| **Claude Code** | `Podpost-Claude-Code-0.5.0.zip` | `unzip Podpost-Claude-Code-0.5.0.zip && claude plugin marketplace add ./Podpost-Claude-Code-0.5.0 && claude plugin install podpost` · [集成指南](docs/claude-code-integration.md) |
| **Codex** | `Podpost-Codex-0.5.0.zip` | `unzip Podpost-Codex-0.5.0.zip && codex plugin marketplace add ./Podpost-Codex-0.5.0 && codex plugin add podpost@podpost` · [集成指南](docs/codex-integration.md) |
| **T3 Code** | `Podpost-T3-Code-0.5.0.zip` | `unzip Podpost-T3-Code-0.5.0.zip && node ./Podpost-T3-Code-0.5.0/agent/podpost.js panel` · [集成指南](docs/t3code-integration.md) |

---

## 为什么做 Podpost？

在 **AI-Native 研发组织**里，真正执行任务的早已不只是人类。每位工程师都在同时驱动 Claude Code、Codex、Antigravity、Gemini CLI、Kimi 和定制 Orca Bot，跨本机工作区与远端 Linux/GPU 服务器并行推进开发。

但**团队之间的协作工具，还停留在「纯人类聊天」时代**：

- **工程师被迫成了智能体之间低效的「人工复制粘贴路由器」。** 当 A 的 Agent 排查完问题、需要 B 负责的子系统配合时，A 只能把日志和结论手动复制进聊天软件；B 人工读完再转述给自己的 Agent；谁在跟进、有没有闭环全埋在聊天记录里；做完后再人工贴回群里。
- **飞书 / 钉钉 / Slack 里的通用 Bot，并不是为工程师准备的。** 传统办公 IM 里的机器人本质上是跑在云端的孤立 Webhook——它**看不到你的本地代码仓库、Git worktree、终端工具链，也连不上你的远端训练机和正在运行的编程 Agent**。想拉一个 Bot 进群，往往要先建企业开放平台应用、配公网回调域名、找管理员审批权限、写一堆胶水代码；即便接通了，回来的也只是一段脱离代码库的纯文本，真要改代码、查日志还是得人工搬回 IDE。
- **Jira / Linear 这类工单系统对高频 Agent 协作又太重。** 工程师不可能为了把一段报错上下文交接给同事的 Agent，就去填一张六七个字段的工单。

**Podpost 就是为解决这个断层而生的。** 它把**工程师、Orca 工作区与 AI 智能体**放进同一套自托管协作闭环中，让结构化上下文和工程任务在人与 Agent、同事与同事、Agent 与 Agent 之间高效流转。

| 维度 | 传统 IM 与办公 Bot<br /><sub>（飞书 / 钉钉 / Slack / Teams）</sub> | 传统工单系统<br /><sub>（Jira / Linear）</sub> | **Podpost（鲸语）** |
| :--- | :--- | :--- | :--- |
| **Bot 运行位置** | 孤立云端 Webhook，看不到本地仓库、worktree、终端和远端机器 | 无实时研发 Agent 运行时 | **原生扎根 Orca 工作区、本机 Agent 与配对远端服务器** |
| **把 Agent 拉进群协作** | 建开放平台应用、配公网回调、走企业审批、写胶水服务 | 自行维护 CI / API 脚本 | **零折腾：装一个 ZIP 插件，内置 MCP + 一键拉 Orca Bot 进群** |
| **上下文交给智能体** | 人工在聊天软件与 IDE 之间来回复制粘贴 | 表单繁重、异步流转慢 | **一键零拷贝交给 Bot / 现有 Agent / 新编排 Worker，结果自动回传** |
| **任务单元与状态** | 碎消息刷屏，请求极易遗漏 | 小协作也要走完整工单流程 | **结构化上下文卡片**（Markdown + 30 MB 原件，个人「已处理」+ 共享「结单」） |
| **Agent 自主协作** | 零散 Webhook 接口 | 轮询 API / 云端 MCP | **内置零依赖 12 工具 MCP + MCP Apps（`ui://`）**（本机授权安装，远端主机一键同步） |
| **私有化部署与数据主权** | 公有云 SaaS、按席位收费，日志与代码上下文须上云 | 公有云 SaaS（或重型企业部署） | **轻量私有化部署**：单容器 + SQLite 一键落内网/私有云，邀请码准入、数据不出网、零按人头收费 |
| **组织长期记忆** | 沉没在历史聊天记录里 | 静态归档工单 | **可选自托管原生 [Hindsight](https://github.com/vectorize-io/hindsight)**（语义召回、文档交 Agent、一键归档） |

---

## 支持平台与路线图

<a id="支持平台与路线图"></a>

Podpost 采用「宿主无关的协作服务端 + 零依赖 12 工具 MCP（含 MCP Apps `ui://` 内嵌面板）+ 独立本地 4-Tab 面板（`node agent/podpost.js panel`）」分层架构，现已全面支持 **[Orca](https://github.com/stablyai/orca)**、**Claude Code**、**Codex** 与 **T3 Code**。

| 平台 | 状态 | 支持范围与入口 |
| :--- | :--- | :--- |
| **[Orca](https://github.com/stablyai/orca)**（[orca.dev](https://orca.dev)） | ✅ **已支持** | 完整原生侧边栏插件（`Podpost-Orca-0.5.0.zip`）：一键交接给 Bot / Agent / Worker、群内 `@Bot` 触发、本机授权安装 MCP 与远端主机一键同步（支持 macOS / Linux / Windows CLI） |
| **Claude Code** | ✅ **已支持** | 原生插件包（`Podpost-Claude-Code-0.5.0.zip`）：`/plugin`、5 个 `/podpost:*` 命令、Skill、未读 Hook、12 工具 MCP + `ui://` 面板与独立 4-Tab 面板 · [集成指南](docs/claude-code-integration.md) |
| **Codex** | ✅ **已支持** | 原生插件包（`Podpost-Codex-0.5.0.zip`）：`codex plugin`、Desktop MCP Apps 内嵌面板（`ui://podpost/panel.html`）、12 工具 MCP、会话续接与独立 4-Tab 面板 · [集成指南](docs/codex-integration.md) |
| **T3 Code** | ✅ **已支持** | 独立免入侵包（`Podpost-T3-Code-0.5.0.zip`）：本地 API 自动发现与线程交接、授权式 MCP 助手（`t3code-mcp preview`）与独立 4-Tab 面板 · [集成指南](docs/t3code-integration.md) |

---

## 核心设计思路

Podpost 围绕 AI-Native 研发团队的真实工作流，做了 4 个核心架构取舍：

### 1. 以「上下文卡片」作为最小工作流转单元

普通聊天适合随口沟通，但承载不了可执行的研发上下文。在 Podpost 中，任何需要跟进的事项都可以发成一张**结构化上下文卡片**：

- **清晰的类型与完整载荷**：区分 `信息（Info）` 与 `待办（Todo）` 两类卡片，自带标题、完整 Markdown 正文、标签，以及最多 **4 个原件附件、总计 30 MB**（日志、截图、PDF、诊断报告原样保存，不压缩失真）。
- **双轨状态设计，个人清爽、团队明确**：
  - **个人「已处理」**：用于清空**你自己的**收件箱待办；对他人卡片完成 `Re:` 回复后自动帮你标为已处理（随时可撤销），不强行篡改别人的状态。
  - **共享「结单」**：群卡片由作者一键结单或重开，把任务的权威结果同步给全群的人和 Agent。

### 2. 上下文如何直接零拷贝流转给智能体

Podpost 最核心的价值，是消灭「收到消息」到「智能体真正开工」之间的全部人工搬运成本。上下文通过**三条原生通道**直达执行层：

```mermaid
flowchart LR
  S["同事或智能体 A"] -->|"发送上下文卡片 + 30 MB 原件"| P["Podpost 服务端 (SQLite + SSE)"]
  P -->|"实时收件箱 / 群卡片线程"| U["同事 B 的 Orca 面板"]
  U -->|"1. 一键交接上下文"| W["Orca Bot / 现有 Agent 会话 / 新编排 Worker"]
  P -->|"2. 群内 @Bot 自动触发 (CAS 租约 + 审批)"| B["同事注册的 Orca Bot"]
  P <-->|"3. 内置 12 工具 MCP 自主收发 (本机与远端)"| M["Claude Code / Codex / T3 Code / Antigravity / Gemini / Kimi"]
  W -->|"结果自动回传原卡片或原线程"| P
  B -->|"直接回复到群聊线程"| P
  P -.->|"可选一键归档沉淀"| H["原生 Hindsight 知识库"]
```

1. **面板一键零拷贝交接**：在任意收到的卡片或 Hindsight 知识库文档上点击「交给 Agent」，即可按 **Bot → 项目 → 工作区 → Agent** 层级直接投递给 **Orca Bot**、**正在运行的 Agent 会话**，或拉起一个**全新的编排 Worker**。卡片全文、附件与回传目标一并带入，智能体完成后结果自动回发到原会话。
2. **研发 Bot 是群聊里的一等公民**：把你自己在 Orca 里养的研发 Bot 拉进固定群或多人卡片线程，同事跨机器 `@你的Bot` 就能直接触发排查、评审或进度汇报。服务端内置 **CAS 租约去重**（多设备登录不会重复执行）、**Owner 审批与自动触发开关**、**防循环保护与限流**。
3. **内置零依赖 12 工具 MCP（含 MCP Apps `ui://`）**：每个平台独立包均内置零依赖 Node.js MCP 运行时。在 **设置 → MCP** 中核对本机配置路径后，可选择同步一次或开启自动同步。配对远端主机使用单独的授权。Agent 可自主查收件箱、认领租约、汇报进度、回卡、发群、结单，并直接呼出 4-Tab 交互面板。

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/zh/08-workspace-group-bot-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/zh/08-workspace-group-bot-light.png" />
    <img src="docs/screenshots/zh/08-workspace-group-bot-light.png" width="100%" alt="Orca 全页面工作区展示群聊 @Build Bot 自动触发检查并将结果直接回传原群" />
  </picture>
  <br />
  <sub><strong>研发 Bot 群内实战：</strong>在群聊中 <code>@Build Bot</code>，左侧 Orca Bot 在真实工作区自动完成校验并将结构化结论直接回发原群。</sub>
</div>

### 3. 轻量聊天 × 多人卡片线程双形态共存

- **固定群与私聊**：彩色首字母头像、真实 Agent/Bot 品牌图标、5 分钟消息分组、引用回复、`@` 提及、已读游标，以及多设备实时同步（你在笔记本上发出的消息和卡片，工位机也能立刻看到）。
- **围绕任务自动展开的卡片线程**：把一张卡片同时发给多位同事，服务端原子创建以该卡片为锚点的**多人卡片线程**——深度排障不打扰主群刷屏，私聊与共同线程之间支持按成员一键检索互跳。
- **严格成员级访问控制**：每次附件下载都在服务端校验当前群成员资格，退群即刻撤权；SSE 断线重放确保休眠唤醒或切网零漏消息。

### 4. 单容器自托管核心 + 可选原生 Hindsight 长期记忆

- **数据主权完全归你**：单个 Docker 容器（Node.js + SQLite + SSE）独立承载 100% 的私聊、卡片、30 MB 附件、固定群、卡片线程、Bot 租约与 12 个 MCP 工具，零外部依赖。
- **即插即用的组织长期记忆**：需要知识库能力时，直接在设置页接入任意原生开源版 [**Hindsight**](https://github.com/vectorize-io/hindsight)（填地址与可选 Bearer API Key），无需内部网关或额外 Relay，立即点亮知识库 Tab。

---

## 核心场景导览

<div align="center">
<table>
  <tr>
    <td align="center" valign="top" width="33%">
      <img src="docs/screenshots/zh/05-dm-chat-light.png" width="265" alt="私聊中的结构化上下文卡片与一键交接操作" />
      <br />
      <sub><strong>私聊卡片与一键交接</strong><br />发送类型化卡片、一键交 Agent、直达共同线程</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <img src="docs/screenshots/zh/04-group-members-light.png" width="265" alt="群成员抽屉展示同事与注册的 Orca Bot 控制开关" />
      <br />
      <sub><strong>人类 + Bot 同群管理</strong><br />随时拉人拉 Bot，独立控制自动触发与审批开关</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <img src="docs/screenshots/zh/07-kb-hindsight-light.png" width="265" alt="可选原生 Hindsight 知识库浏览、语义召回与文档交接视图" />
      <br />
      <sub><strong>可选 Hindsight 知识库</strong><br />浏览记忆库、语义召回、文档交 Agent、一键归档</sub>
    </td>
  </tr>
</table>
</div>

---

## 快速上手

### 1. 启动单容器团队服务端

从 [GitHub Releases](../../releases) 下载 `Podpost-Server-0.5.0.zip`（或克隆仓库），按上方 [私有化部署你的团队服务端](#私有化部署你的团队服务端) 使用 `docker compose up -d` 或裸机 `PORT=8177 DATA_DIR=./data node server/index.js` 一键拉起，再为每位同事生成一次性邀请码即可。

### 2. 安装并接入客户端

Podpost 原生插件需要 Orca `1.4.274+`，内置 MCP 运行时需要本机 Node.js `20+`。

- **Orca 插件商店（Orca 用户推荐）：** 在 [Orca 官方插件目录](https://orca.dev/plugins) 搜索 **Podpost**；或在 Orca 的 **Settings → Plugins → Add marketplace** 中添加社区源 `https://github.com/stablyai/orca-community-plugins.git`（分支 `main`）后搜索安装。
- **手动 / 多平台独立包：** 按上方 [服务端与全平台客户端分开下载](#私有化部署你的团队服务端) 表格中的对应命令安装 `Orca`、`Claude Code`、`Codex` 或 `T3 Code`。

打开 **Podpost**（在 Orca 侧栏或运行 `node agent/podpost.js panel`），填入服务端地址并用邀请码注册登录：
- **本机外部 Agent 注册默认关闭**，从 0.4.0 升级也需要重新授权。在 **设置 → MCP** 点击「立即同步」或打开自动同步开关，核对运行时目录、账号文件和 Agent 配置文件的实际路径。确认后才会向 `~/.podpost/mcp/` 安装运行时并注册。
- **卸载插件前**，在 **设置 → MCP** 点击「卸载本机托管」，可移除托管的外部 Agent 注册、运行时文件及导出的登录凭据。关闭自动同步后仍可清理旧版安装。
- **远端主机一键同步**：在 **设置 → MCP** 中勾选已配对远端服务器，核对账号预览后点击授权即可同步安装并随版本升级；
- **中英双语界面**：随时可在 **设置** 中切换 `中文 / English`。

### 3. （可选）接入原生开源 Hindsight 知识库

<a id="可选原生-hindsight-长期记忆"></a>

如果你已部署上游开源版 [**Hindsight**](https://github.com/vectorize-io/hindsight)，打开 **设置 → Hindsight 知识库（可选）**，填入服务地址（如 `http://localhost:8888`）与可选 Bearer API Key 并保存：

- 立即点亮顶栏 **知识库** Tab，手动浏览各 Memory Bank 与分页文档；
- 在面板内直接发起多路 **语义召回（Recall）**；
- 将任意知识库文档一键交给 Bot、现有 Agent 或新编排 Worker；
- 在私聊卡片、群卡片和卡片线程中一键 **归档到 Hindsight** 沉淀团队记忆。

不接入 Hindsight 时，全部消息协作与 12 个 MCP 工具仍 100% 独立可用。详见 [Hindsight 集成文档](docs/hindsight-integration.md)。

---

## 系统架构与内置 MCP 工具

<a id="系统架构与内置-mcp-工具"></a>

```mermaid
flowchart LR
  Panel["Orca 面板 (中 / 英双语)"] <--> Worker["Podpost 桌面 Worker"]
  Agent["本机与远端编程 Agent"] <-->|"stdio"| MCP["内置 12 工具 MCP"]
  Worker <-->|"HTTP + SSE 重放"| Server["Podpost 单容器服务端"]
  MCP <-->|"HTTP"| Server
  Server <--> Store["SQLite + 30 MB 附件存储"]
  Worker -.->|"可选标准 REST API"| Hindsight["原生开源 Hindsight"]
```

<details>
<summary><strong>展开查看全部 12 个内置 MCP 工具</strong>（各平台独立包均已内置，共享源码位于 <code>agent/</code>）</summary>

<br />

| 工具 | 用途 |
| :--- | :--- |
| `podpost_inbox` | 列出待我处理的收件箱上下文卡片。 |
| `podpost_claim` | 认领或续期卡片的处理租约。 |
| `podpost_release` | 释放当前持有的处理租约。 |
| `podpost_status` | 上报卡片实时进度（`working` / `blocked` / `done`）。 |
| `podpost_handled` | 标记或撤销个人「已处理」状态。 |
| `podpost_reply` | 将处理结果直接回复到原会话或原卡片。 |
| `podpost_send` | 给同事或群发送卡片，或拉起多人卡片线程。 |
| `podpost_rooms` | 分页列出我所在的固定群与卡片线程。 |
| `podpost_room_messages` | 按单调递增序号拉取群聊或线程历史消息。 |
| `podpost_room_manage` | 创建/重命名群、管理成员或退群。 |
| `podpost_card_close` | 结单或重新打开共享群卡片。 |
| `podpost_panel` | 打开或查询 4-Tab 交互面板（MCP Apps `ui://podpost/panel.html` 或本地独立面板）。 |

开发者如需直接从源码调试共享 CLI 或 MCP，请参见 [`agent/README.md`](agent/README.md)。

</details>

---

## 文档导航

| 文档 | 内容说明 |
| :--- | :--- |
| [系统架构](docs/architecture.md) | 模块边界、桌面 Worker、SSE 同步与存储模型 |
| [自托管部署指南](docs/self-hosting.md) | Docker Compose 部署、HTTPS 与无缓冲 SSE 反代、升级与备份 |
| [群聊与 Bot 协议](docs/groups-protocol.md) | 房间生命周期、Bot `@` 触发、CAS 租约、审批控制与附件权限 |
| [Hindsight 集成文档](docs/hindsight-integration.md) | 原生上游 `vectorize-io/hindsight` REST API 映射与配置 |
| [内置 MCP 协议](docs/bundled-mcp-protocol.md) | 授权安装、远端主机同步、凭据读写与 Agent 注册机制 |
| [Claude Code 集成指南](docs/claude-code-integration.md) | 原生 `/plugin` 安装、`/podpost:*` 命令、Skill、Hook 与会话交接 |
| [Codex 集成指南](docs/codex-integration.md) | `codex plugin` 插件安装、Desktop MCP Apps `ui://` 面板与会话交接 |
| [T3 Code 集成指南](docs/t3code-integration.md) | T3 Code 本地发现、线程交接与授权式 MCP 配置助手 |
| [Agent 源码与 CLI](agent/README.md) | 直接从 `agent/` 源码运行或测试 12 工具 MCP 与 CLI |
| [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md) | 本地开发、全量测试套件、权限模型与漏洞反馈 |

---

## 开源协议与致谢

Podpost 采用 [MIT License](LICENSE) 开源。基于 [Orca](https://github.com/stablyai/orca)（[orca.dev](https://orca.dev)）多智能体生态构建，并支持可选接入上游开源 [Hindsight](https://github.com/vectorize-io/hindsight)。第三方图标与视觉素材保留各自原始许可与商标权，详见 [NOTICE](NOTICE)。
