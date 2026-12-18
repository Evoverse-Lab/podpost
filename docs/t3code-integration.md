# T3 Code Integration Guide / T3 Code 零侵入接入指南

Podpost integrates with **T3 Code (`pingdotgg/t3code`)** using a **zero-invasion local control-plane API + opt-in MCP** design—no T3 Code fork or source patch is required. Run Podpost's standalone 4-Tab panel side-by-side with T3 Code (Desktop or `t3 serve`) to dispatch cards, collaborate with Git worktrees/threads, automate `Re:` replies, and trigger group `@Bot` workflows.

Podpost 通过**零侵入本地控制面 API + 显式授权（Opt-in）MCP**与 **T3 Code（`pingdotgg/t3code`）**深度打通，无需修改或维护 T3 Code Fork。将 Podpost 独立 4-Tab 可视化面板与 T3 Code 并排使用，即可直接发现项目/Worktree/线程、一键派发卡片与知识库文档、自动回传 `Re:` 结果卡以及驱动群 `@Bot`。

---

## 1. Architecture & Verified Protocol / 架构与真实协议

The adapter (`src/host/t3code-adapter.ts`) speaks T3 Code's native Orchestration v2 HTTP + WebSocket RPC protocol:

1. **Automatic Local Discovery / 本机自动发现**
   - Explicit override: `PODPOST_T3CODE_URL` (or panel setting)
   - Live runtime file: `<T3CODE_HOME>/userdata/server-runtime.json` and `<T3CODE_HOME>/dev/server-runtime.json` (`T3CODE_HOME` defaults to `~/.t3` on macOS, Linux, and Windows; stale records whose PID is no longer alive are ignored)
   - Default loopback fallback: `http://127.0.0.1:3773`
   - Fast health probe: `GET /.well-known/t3/environment` with `<= 500ms` timeout so offline T3 Code degrades immediately without stalling the Podpost panel.

2. **Authentication Handshake / 鉴权握手**
   - Session probe: `GET /api/auth/session` with `Authorization: Bearer <token>`
   - Supports either a **scoped Bearer token** (`t3 auth session issue --token-only`) or a **one-time pairing token** (`t3 pair` / `t3 auth pairing create`), which Podpost automatically exchanges via `POST /oauth/token` (`grant_type=urn:ietf:params:oauth:grant-type:token-exchange`).
   - WebSocket RPC upgrade: mints a short-lived ticket via `POST /api/auth/websocket-ticket/rpc` (fallback `/api/auth/websocket-ticket`), then connects to `ws://<host>:<port>/ws?orchestrationProtocol=2&wsTicket=<ticket>`.

3. **Target Tree, Handoff & Turn Completion / 目标树、派发与自动回传**
   - Reads **Projects → Worktrees/Branches → Active Threads** via `GET /api/orchestration/shell` (header `x-t3-orchestration-protocol: 2`) plus WebSocket RPC `server.getConfig` (installed providers such as Claude Code / Codex) and `vcs.listRefs` (Git worktrees & branches).
   - **Dispatch to new thread**: `orchestration.launchThread` (supports main checkout `root`, `existing_worktree`, or creating a new `worktree`).
   - **Dispatch to existing thread**: `orchestration.dispatchCommand` with `type: "message.dispatch"` (`start_immediately` or `queue_after_active`).
   - **Auto-reply (`autoReply`)**: subscribes to `orchestration.subscribeThread` and waits for the turn's run to reach a terminal status (`completed` / `failed` / `cancelled` / `interrupted`). If the agent already called `podpost_reply` via MCP, no duplicate card is sent; otherwise Podpost packages the final assistant answer into a `Re:` card (`tags: ["agent-result", "t3code"]`) and marks the source card handled.

---

## 2. Quick Setup / 快速配置

### Step 0: Download & Launch (`Podpost-T3-Code-0.5.0.zip`) / 下载并启动独立包

Download **`Podpost-T3-Code-0.5.0.zip`** from GitHub Releases and unpack it:

```sh
unzip Podpost-T3-Code-0.5.0.zip
node ./Podpost-T3-Code-0.5.0/agent/podpost.js panel
node ./Podpost-T3-Code-0.5.0/agent/podpost.js t3code-mcp preview
```

### Step 1: Issue a T3 Code Token / 获取 T3 Code 鉴权令牌

When T3 Code Desktop or `t3 serve` is running locally, issue a scoped token for Podpost:

```sh
# Option A (recommended): scoped bearer token
t3 auth session issue --token-only --label "Podpost"

# Option B: one-time pairing token (Podpost exchanges it automatically via /oauth/token)
t3 pair
```

Configure Podpost environment variables (or enter them in the Podpost Settings tab):

```sh
export PODPOST_T3CODE_TOKEN="<token-from-above>"
# Optional if T3 Code listens on a custom host/port:
export PODPOST_T3CODE_URL="http://127.0.0.1:3773"
```

### Step 2: Opt-in MCP Registration / 显式授权注册 MCP

T3 Code supports a **native global MCP registry** in `<T3CODE_HOME>/userdata/settings.json` under `mcpServers`, which T3 Code automatically injects into **every** provider session (Claude Code, Codex, Cursor, OpenCode, Pi, etc.) without touching each provider's own config files.

Podpost's MCP helper (`src/host/t3code-mcp.ts`) enforces strict opt-in consent:

1. **Preview (`preview()`)** — Strictly read-only. Shows exact target paths (`~/.t3/userdata/settings.json`, plus optional provider configs `~/.claude.json`, `~/.codex/config.toml`, `~/.cursor/mcp.json`) and generates a bound `consentId`.
2. **Confirm & Install (`install({ confirmed: true, consentId })`)** — Writes `mcpServers.podpost` via live `server.updateSettings` WS RPC when T3 Code is online (or atomic disk write when offline). Never overwrites existing external `podpost` entries.
3. **Trace-free Uninstall (`uninstall()`)** — Verifies each entry against Podpost's local ownership ledger (`~/.podpost/mcp/t3code-ownership.json`) before removing it; user-modified entries are left untouched.

T3 Code native `settings.json` entry written after explicit confirmation:

```json
{
  "mcpServers": {
    "podpost": {
      "enabled": true,
      "transport": {
        "type": "stdio",
        "command": "/absolute/path/to/node",
        "args": ["/absolute/path/to/.podpost/mcp/mcp.js"],
        "env": []
      }
    }
  }
}
```

---

## 3. Side-by-Side 4-Tab Panel Workflow / 并排 4-Tab 面板工作流

Place the Podpost 4-Tab panel (**Chat / Cards / Rooms / Knowledge Base**) beside your T3 Code window:

- **Cards → T3 Code Handoff**: Select any incoming colleague card or Knowledge Base document, pick a T3 Code **Project → Worktree → Existing Thread** (or **New Claude Code / Codex Thread**), and toggle `autoReply`.
- **Automatic `Re:` Loop**: Follow live progress in T3 Code; when the turn completes, Podpost delivers the conclusion as a `Re:` card back to the colleague (deduplicating automatically if the agent already called `podpost_reply`).
- **Group `@Bot` Routing**: Bind a group `@Bot` to any T3 Code project (`runBotTrigger`). When teammates mention `@bot` in a room, Podpost spawns/dispatches a T3 Code thread with room context and posts the final answer back into the room.
