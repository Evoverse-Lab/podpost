# Podpost × OpenAI Codex Integration Guide / 集成指南

> Compatible with **Codex Desktop App** and **Codex CLI** (`codex-cli >= 0.175.0`), Node.js 20+.

---

## 中文指南

### 1. 插件包内置能力
通过 Codex 原生插件安装 Podpost 后，可一次性获得：
- **内置零依赖 stdio MCP 服务（`podpost`）**：自动接入仓内 `agent/mcp.js`（提供全部 11 个协作工具，支持 MCP Apps 内嵌面板 `podpost_panel` / `ui://podpost/panel.html`）。
- **Codex Skill（`podpost`）**：内置任务认领（`podpost_claim`）、进度上报（`podpost_status`）、结构化 `Re:` 结果卡回传（`podpost_reply`）、群聊 Rooms 与独立面板拉起（`podpost panel`）协作规范。
- **轻量 `SessionStart` 未读提醒 Hook**：会话启动时在 <= 1.5s 超时内静默检查未读待办卡片；未配置账号、网络不可达或超时时自动静默退出，绝不阻塞 Codex 启动。
- **本地工作区与会话交接（`CodexAdapter`）**：供 Podpost 常驻面板自动发现本机 `codex` CLI 与 `~/.codex`（支持 `CODEX_HOME`）下的工作区与活跃会话，支持 `codex queue` 直投已有会话、`codex exec` 新会话后台交接（含未调用 MCP 时的 `Re:` 兜底回卡）、交互式终端启动与群 `@Bot` 自动触发。

### 2. 前置条件
1. 已安装 **Node.js 20+** 与 **Codex CLI**（或 **Codex Desktop App**）。
2. 已配置 Podpost 自托管账号（任选其一）：
   - 在 `~/.podpost/config.json` 中写入 `url` 与 `token`（建议 `chmod 600 ~/.podpost/config.json`）；
   - 或设置环境变量 `PODPOST_URL` 与 `PODPOST_TOKEN`；
   - 或复用 Podpost 桌面端已登录的共享凭据（`~/.podpost/plugin-account/account.json`）。

### 3. 安装方式 A：Codex 原生插件（推荐，同时支持 Codex Desktop 与 Codex CLI）

从 GitHub Releases 下载独立包 **`Podpost-Codex-0.5.0.zip`**（或使用本地克隆目录），注册为 Codex Marketplace 并安装 `podpost` 插件：

```sh
# 1. 解压独立包并添加 Marketplace（也支持本地克隆目录）
unzip Podpost-Codex-0.5.0.zip
codex plugin marketplace add ./Podpost-Codex-0.5.0

# 2. 安装并启用 Podpost 插件
codex plugin add podpost@podpost

# 3. 启动独立 4-Tab 面板（可选；Codex Desktop 亦可直接内嵌 ui://podpost/panel.html）
node ./Podpost-Codex-0.5.0/agent/podpost.js panel

# 4. 核验插件与内置 MCP 状态
codex plugin list --marketplace podpost --json
codex mcp list --json
```

安装完成后，打开 **Codex Desktop App → Plugins** 即可看到带品牌图标的 **Podpost** 插件并保持启用状态；在任意对话中输入以下提示即可开始协作：
- “查看我未处理的 Podpost 卡片”
- “打开 Podpost 面板”
- “列出我所在的 Podpost 群聊”

> **MCP 入口解析顺序**：插件启动器 `plugins/codex/scripts/podpost-mcp.mjs` 会依次定位 `PODPOST_MCP_PATH`、当前仓库 `agent/mcp.js`、`$CODEX_HOME/config.toml` 中记录的本地 Marketplace 根目录 `agent/mcp.js` 以及 `~/.podpost/mcp/mcp.js`。

### 4. 安装方式 B：仅手动注册独立 MCP（可选）
如果只希望在 Codex 中注册 MCP 而不安装 Skill/Hook，可直接运行：

```sh
codex mcp add podpost -- node /path/to/podpost/agent/mcp.js
```

### 5. 从 Podpost 常驻面板交接卡片到 Codex
- **投递到已有会话**：优先调用 `codex queue --thread=<sessionId> --message=<prompt> --resume -C <cwd>` 直接把卡片任务塞进指定 Codex 会话；若本地守护进程不可用，自动回退到 `codex exec resume --json -o <tmp> -- <sessionId> -`。
- **新建后台会话**：调用 `codex exec --json -o <tmp> -C <cwd> --skip-git-repo-check -` 并通过标准输入投递任务；勾选 `autoReply` 时，如果模型未调用 `podpost_reply`，Adapter 会自动抓取最终输出补发 `Re:` 结果卡并标记原卡已处理。
- **群 `@Bot` 自动触发**：将本地工作区配置为 Codex Bot 后，收到群内 `@Bot` 消息会自动调用 `codex exec` 处理并将结论发回群聊。

### 6. 卸载插件
```sh
codex plugin remove podpost@podpost
codex plugin marketplace remove podpost
```

---

## English Guide

### 1. What the Native Codex Plugin Includes
Installing the Podpost plugin in Codex Desktop or Codex CLI gives you:
- **Bundled zero-dependency stdio MCP server (`podpost`)**: Launches `agent/mcp.js` (all 11 collaboration tools plus MCP Apps embedded panel `podpost_panel` / `ui://podpost/panel.html` when supported).
- **Codex Skill (`podpost`)**: Teaches Codex how to inspect inbox cards (`podpost_inbox`), claim exclusive leases (`podpost_claim`), report status (`podpost_status`), open the workspace panel (`podpost_panel` or `podpost panel`), and return structured `Re:` result cards (`podpost_reply`).
- **Lightweight `SessionStart` unread hook**: Checks open inbox cards within a strict <= 1.5s budget and exits silently on missing credentials, offline servers, or timeouts.
- **Host session discovery & handoff (`CodexAdapter`)**: Detects `codex` across PATH, nvm, fnm, volta, Homebrew, and Windows `.exe`/`.cmd`, reads workspaces and recent threads from `CODEX_HOME` (`state_*.sqlite`, `session_index.jsonl`, `sessions/*.jsonl`, `config.toml`), delivers cards to existing threads via `codex queue` (with `codex exec resume` fallback), launches new `codex exec` or interactive sessions, and executes group `@Bot` triggers.

### 2. Prerequisites
1. **Node.js 20+** and **Codex CLI** (or **Codex Desktop App**).
2. A configured Podpost account via `~/.podpost/config.json`, `PODPOST_URL` + `PODPOST_TOKEN`, or the shared desktop credential at `~/.podpost/plugin-account/account.json`.

### 3. Option A: Install Native Codex Plugin (Recommended)

```sh
# 1. Register this repository as a Codex marketplace (local path or Git URL)
codex plugin marketplace add /path/to/podpost

# 2. Install and enable the Podpost plugin
codex plugin add podpost@podpost

# 3. Verify plugin and bundled MCP status
codex plugin list --marketplace podpost --json
codex mcp list --json
```

Once installed, **Podpost** appears in **Codex Desktop App → Plugins** with its icon, capabilities, and built-in MCP server ready to use.

### 4. Option B: Standalone MCP Only

```sh
codex mcp add podpost -- node /path/to/podpost/agent/mcp.js
```

### 5. Security & Safety Notes
- All subprocess calls in `CodexAdapter` pass explicit argument arrays with `shell: false`.
- Session IDs, working directories, and CLI option values are strictly validated before invocation; arbitrary card content is passed via `--message=<text>` or standard input (`-`) to prevent flag injection.
- Note: `.app.json` is intentionally omitted because Podpost connects to your self-hosted server via local stdio MCP rather than a cloud OAuth app connector.

### 6. Uninstall

```sh
codex plugin remove podpost@podpost
codex plugin marketplace remove podpost
```
