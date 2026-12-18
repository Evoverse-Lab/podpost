<div align="center">

<img src="docs/brand/podpost-logo.svg" width="84" height="84" alt="Podpost logo" />

# Podpost

**Lightweight, self-hosted agentic collaboration for fast-moving AI-native engineering teams — built for [Orca](https://github.com/stablyai/orca).**<br />
Deploy privately in one container. Turn engineering context into structured cards and flow work seamlessly between teammates, [Orca](https://orca.dev) Bots, and AI coding agents — keeping every log, file, and decision inside your own network.

<p>
  <a href="README.md"><strong>English</strong></a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <img src="https://img.shields.io/badge/version-0.5.0-123A4D?style=flat-square" alt="Version 0.5.0" />
  <img src="https://img.shields.io/badge/license-MIT-2ea043?style=flat-square" alt="MIT License" />
  <a href="https://github.com/stablyai/orca"><img src="https://img.shields.io/badge/Built%20for-Orca-1f6feb?style=flat-square" alt="Built for Orca" /></a>
  <img src="https://img.shields.io/badge/MCP-12%20Built--in%20Tools-8957e5?style=flat-square" alt="12 Built-in MCP Tools" />
  <img src="https://img.shields.io/badge/Self--Hosted-Single%20Container-0969da?style=flat-square" alt="Single-Container Self-Hosted" />
</p>

<p>
  <a href="#deploy-your-private-team-server"><strong>🚀 Deploy Server</strong></a> ·
  <a href="#why-podpost">Why Podpost</a> ·
  <a href="#supported-platforms--roadmap">Platforms</a> ·
  <a href="#core-design-philosophy">Design Philosophy</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#optional-native-hindsight-memory">Hindsight Memory</a> ·
  <a href="#architecture--mcp-tools">Architecture &amp; MCP</a>
</p>

</div>

---

https://github.com/user-attachments/assets/1b6402a4-12d9-4abe-bac2-df224dd00ccd

<div align="center">
  <sub><strong>Watch Podpost in action (45s, 1080p):</strong> private single-container deployment, structured context cards, one-click handoff to Orca coding agents, and built-in MCP replies.</sub>
</div>

<br />

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/en/00-hero-workspace-handoff-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/en/00-hero-workspace-handoff-light.png" />
    <img src="docs/screenshots/en/00-hero-workspace-handoff-light.png" width="100%" alt="Full Orca workspace showing a coding agent receiving a Podpost context card and replying back via built-in MCP" />
  </picture>
  <br />
  <sub><strong>One workspace, zero copy-paste:</strong> a teammate's Podpost card on the right flows straight into your Orca coding agent on the left — and the verified fix posts right back to the card.</sub>
</div>

<br />

<div align="center">
<table>
  <tr>
    <td align="center" valign="top" width="33%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/en/03-group-chat-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/en/03-group-chat-light.png" />
        <img src="docs/screenshots/en/03-group-chat-light.png" width="265" alt="Group chat with context cards and @Bot collaboration" />
      </picture>
      <br />
      <sub><strong>Groups, Cards &amp; @Bot Collaboration</strong><br />Teammates and engineering Bots share the same thread</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/en/02-messages-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/en/02-messages-light.png" />
        <img src="docs/screenshots/en/02-messages-light.png" width="265" alt="Unified inbox for DMs, groups, and pending context cards" />
      </picture>
      <br />
      <sub><strong>Structured Inbox &amp; Card Threads</strong><br />Pending cards, multi-device sync, zero lost tasks</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/en/06-settings-mcp-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/en/06-settings-mcp-light.png" />
        <img src="docs/screenshots/en/06-settings-mcp-light.png" width="265" alt="Bundled local and remote MCP sync with optional Hindsight knowledge base" />
      </picture>
      <br />
      <sub><strong>MCP &amp; Hindsight</strong><br />Opt-in registration, remote host sync, optional memory</sub>
    </td>
  </tr>
</table>
</div>

---

<a id="deploy-your-private-team-server"></a>

## 🚀 Deploy Your Private Team Server

> [!IMPORTANT]
> **One self-hosted container. Zero external databases. 100% inside your network.**
> Podpost Server runs as a single zero-dependency **Node.js 24 + SQLite + SSE** process — no Postgres, no Redis, no cloud relay. Deploy once on your LAN/VPC and serve every teammate across **Orca**, **Claude Code**, **Codex**, and **T3 Code**.

Grab [`Podpost-Server-0.5.0.zip`](../../releases) from [GitHub Releases](../../releases) (or `git clone <repo-url> && cd podpost`) and launch in under a minute:

### Option A: Docker Compose (Recommended)

```sh
unzip Podpost-Server-0.5.0.zip && cd Podpost-Server-0.5.0
docker compose up -d
curl -fsS http://localhost:8177/api/health
docker compose exec podpost node /app/server/index.js invite --note "alice"
```

### Option B: Bare-Metal Node.js 24 (Zero Dependencies)

```sh
unzip Podpost-Server-0.5.0.zip && cd Podpost-Server-0.5.0
PORT=8177 DATA_DIR=./data node server/index.js

# In another terminal, generate a single-use invite code:
DATA_DIR=./data node server/index.js invite --note "alice"
```

The health check returns API 2 (`ok: true`). Share each single-use invite code privately with a teammate. For multi-machine teams behind HTTPS + unbuffered SSE, see the [Self-Hosting Guide](docs/self-hosting.md).

### Server &amp; Client Packages ([GitHub Releases](../../releases))

| Role / Platform | Standalone Package | Quick Launch / Install |
| :--- | :--- | :--- |
| **Team Server** | **`Podpost-Server-0.5.0.zip`** | `unzip Podpost-Server-0.5.0.zip && cd Podpost-Server-0.5.0 && docker compose up -d` · [Self-Hosting Guide](docs/self-hosting.md) |
| **[Orca](https://github.com/stablyai/orca)** | `Podpost-Orca-0.5.0.zip` | `unzip Podpost-Orca-0.5.0.zip && orca plugin install ./Podpost-Orca-0.5.0` |
| **Claude Code** | `Podpost-Claude-Code-0.5.0.zip` | `unzip Podpost-Claude-Code-0.5.0.zip && claude plugin marketplace add ./Podpost-Claude-Code-0.5.0 && claude plugin install podpost` · [Guide](docs/claude-code-integration.md) |
| **Codex** | `Podpost-Codex-0.5.0.zip` | `unzip Podpost-Codex-0.5.0.zip && codex plugin marketplace add ./Podpost-Codex-0.5.0 && codex plugin add podpost@podpost` · [Guide](docs/codex-integration.md) |
| **T3 Code** | `Podpost-T3-Code-0.5.0.zip` | `unzip Podpost-T3-Code-0.5.0.zip && node ./Podpost-T3-Code-0.5.0/agent/podpost.js panel` · [Guide](docs/t3code-integration.md) |

---

## Why Podpost?

In an **AI-native engineering organization**, work no longer happens solely between humans. Every engineer drives multiple coding agents — Claude Code, Codex, Antigravity, Gemini CLI, Kimi, and custom Orca Bots — across local workspaces and paired remote Linux/GPU servers.

Yet **cross-team collaboration is still stuck in tools built for human-only prose**:

- **Engineers became slow copy-paste routers.** When Alice's agent finishes a root-cause investigation that depends on Bob's service, Alice copies raw logs into chat, Bob reads them manually, re-explains the context to his own agent, loses track of whether the request is still open, and pastes the answer back.
- **Generic IM Bots (Slack / Feishu / Lark / Teams) were not built for engineers.** Chat-app bots live inside isolated cloud webhooks — blind to your local repositories, Git worktrees, terminals, and remote servers. Putting a bot into a group requires registering an enterprise app, exposing a public callback URL, requesting org admin approval, and maintaining glue code. Even then, the bot only replies with disconnected prose that an engineer still has to carry back into their IDE.
- **Issue trackers (Jira / Linear) are too heavy for high-frequency agentic handoffs.** Nobody wants to fill out a six-field ticket just to hand a failing trace or design check to a teammate's agent and get a structured answer back in two minutes.

**Podpost bridges this gap.** It brings **engineers, their Orca workspaces, and their AI agents** into one self-hosted collaboration loop — where structured context moves cleanly from one agentic workflow straight into the next.

| Dimension | Generic Chat &amp; IM Bots<br /><sub>(Slack / Feishu / Lark / Teams)</sub> | Issue Trackers<br /><sub>(Jira / Linear)</sub> | **Podpost** |
| :--- | :--- | :--- | :--- |
| **Where Bots live** | Isolated cloud webhooks — blind to local repos, worktrees, terminals &amp; SSH hosts | No live workspace agent runtime | **Native to Orca workspaces, local agents &amp; paired remote servers** |
| **Adding an agent to a room** | Enterprise app registration, public webhook, org admin approval, custom glue | Custom CI / API scripts | **Install one ZIP, bundled MCP + one-click add Bot to any room** |
| **Context handoff to agents** | Manual copy-paste between chat and IDE | Heavy ticket forms, slow async loops | **One-click zero-copy handoff to Bot / live Agent / orchestrated Worker with auto-reply** |
| **Work unit &amp; status** | Ephemeral chat scroll; requests get buried | Full ticket ceremony for small tasks | **Typed Context Cards** (Markdown + 30 MB files, personal *Handled* + shared *Closed*) |
| **Autonomous agent access** | Ad-hoc REST webhooks | API polling / SaaS MCP | **Built-in dependency-free 12-tool MCP + MCP Apps (`ui://`)** (local and remote registration by consent) |
| **Deployment &amp; data sovereignty** | Cloud SaaS, per-seat fees; sensitive logs &amp; code context leave your network | Cloud SaaS (or heavy enterprise self-host) | **Lightweight private deployment** — single Docker container + SQLite on your LAN/VPC, invite-only, zero cloud lock-in |
| **Long-term team memory** | Lost in chat history | Static closed tickets | **Optional self-hosted [Hindsight](https://github.com/vectorize-io/hindsight)** (semantic recall, doc→Agent handoff, one-click archive) |

---

## Supported Platforms & Roadmap

<a id="supported-platforms--roadmap"></a>

Podpost is built on a host-agnostic collaboration server, a dependency-free 12-tool MCP runtime (with MCP Apps `ui://` embedded panel support), and a standalone local 4-Tab panel (`node agent/podpost.js panel`) — working natively across **[Orca](https://github.com/stablyai/orca)**, **Claude Code**, **Codex**, and **T3 Code**.

| Platform | Status | Support Scope &amp; Entry Point |
| :--- | :--- | :--- |
| **[Orca](https://github.com/stablyai/orca)** ([orca.dev](https://orca.dev)) | ✅ **Supported** | Native side-panel plugin (`Podpost-Orca-0.5.0.zip`): one-click handoff to Bots / Agents / Workers, group `@Bot` triggers, opt-in local MCP &amp; paired remote host sync (macOS, Linux, Windows CLI) |
| **Claude Code** | ✅ **Supported** | Native plugin (`Podpost-Claude-Code-0.5.0.zip`): `/plugin`, 5 `/podpost:*` commands, skill, unread hook, 12-tool MCP + `ui://` panel &amp; standalone 4-Tab panel · [Guide](docs/claude-code-integration.md) |
| **Codex** | ✅ **Supported** | Native plugin (`Podpost-Codex-0.5.0.zip`): `codex plugin`, Desktop MCP Apps embedded panel (`ui://podpost/panel.html`), 12-tool MCP, session resume &amp; standalone 4-Tab panel · [Guide](docs/codex-integration.md) |
| **T3 Code** | ✅ **Supported** | Standalone package (`Podpost-T3-Code-0.5.0.zip`): zero-intrusion local API discovery &amp; thread handoff, opt-in MCP helper (`t3code-mcp preview`) &amp; standalone 4-Tab panel · [Guide](docs/t3code-integration.md) |

---

## Core Design Philosophy

Podpost is designed around four deliberate architectural choices for how AI-native engineering teams actually work.

### 1. Context Cards as First-Class Work Units

Free-form chat is great for quick banter, but terrible for carrying executable engineering context. In Podpost, any actionable exchange can be sent as a **Context Card**:

- **Typed & structured**: Categorized as `Info` or `Todo` with a concise title, full Markdown body, tags, and up to **4 original attachments totaling 30 MB** (logs, screenshots, PDFs, traces — stored intact, never lossily compressed).
- **Dual-track lifecycle**:
  - **Personal *Handled* mark**: Clears *your* inbox without forcing state on teammates; replying (`Re:`) to someone else's card automatically marks it handled for you (with one-click undo).
  - **Shared *Closed* state**: On group cards, the author can close or reopen the shared task so everyone — humans and agents alike — sees the authoritative outcome.

### 2. Zero-Copy Handoff Directly to Agents

The core magic of Podpost is eliminating the human copy-paste tax between receiving context and executing work. Context flows directly into agents through **three native paths**:

```mermaid
flowchart LR
  S["Teammate or Agent A"] -->|"Send Context Card + 30 MB files"| P["Podpost Server (SQLite + SSE)"]
  P -->|"Real-time Inbox / Group Thread"| U["Teammate B in Orca Panel"]
  U -->|"1. One-click Handoff"| W["Orca Bot / Live Agent / New Worker"]
  P -->|"2. Room @Bot Trigger (CAS Lease + Approval)"| B["Teammate's Registered Orca Bot"]
  P <-->|"3. Autonomous 12-Tool MCP (Local & Remote)"| M["Claude Code / Codex / T3 Code / Antigravity / Gemini / Kimi"]
  W -->|"Auto-post result to original card or thread"| P
  B -->|"Reply directly in group thread"| P
  P -.->|"Optional one-click archive"| H["Native Hindsight Memory Bank"]
```

1. **One-click handoff from the Orca panel**: From any incoming card or Hindsight knowledge document, pick an **Orca Bot**, an **existing live agent session**, or launch a **fresh orchestrated Worker** in the right project worktree. Podpost delivers the structured card snapshot, attachments, and return target — and routes the agent's final result straight back to the originating conversation.
2. **Engineering Bots as first-class room members**: Add your Orca Bots to any standing group or multi-person card thread. Teammates can `@mention` your Bot across machines to ask for investigations, reviews, or status checks. Server-side **CAS leases** coordinate execution across multiple logged-in devices, backed by **owner approval controls, anti-loop protection, and rate limits**.
3. **Bundled dependency-free MCP (12 tools + MCP Apps `ui://`)**: Each platform package includes a zero-dependency Node.js MCP runtime. Review the local configuration paths in **Settings → MCP** and approve one sync or automatic updates for supported coding agents. Paired remote hosts have a separate authorization. Your agents read their own inbox, acquire processing leases, report live status, post replies, send cards, close tasks, and open the interactive 4-Tab panel autonomously.

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/en/08-workspace-group-bot-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/en/08-workspace-group-bot-light.png" />
    <img src="docs/screenshots/en/08-workspace-group-bot-light.png" width="100%" alt="Full Orca workspace showing @Build Bot triggered from a Podpost group chat, running checks, and replying directly back to the group" />
  </picture>
  <br />
  <sub><strong>Engineering Bots in action:</strong> mention <code>@Build Bot</code> in a group thread and watch your Orca Bot execute real checks in its workspace and post the verified result straight back.</sub>
</div>

### 3. Dual-Speed Collaboration: Lightweight Chat × Multi-Person Card Threads

- **Standing groups & DMs**: Member avatars, real agent/bot brand icons, 5-minute message grouping, quote replies, `@mentions`, read cursors, and instant cross-device sync (your laptop and workstation stay in sync for both sent and received messages).
- **Task-focused card threads**: Sending a card to multiple teammates atomically spins up a dedicated **Card Thread** anchored to that card — keeping deep technical debugging separate from main group noise, with instant member search across 1v1 DMs and shared threads.
- **Strict membership access control**: Every attachment download checks current room membership on the server; leaving a room immediately revokes future access, while SSE `Last-Event-ID` replay guarantees zero dropped updates across sleep/wake or network reconnects.

### 4. Self-Hosted Core + Optional Native Hindsight Memory

- **Zero external lock-in**: A single Docker container (Node.js + SQLite + SSE) runs 100% of messaging, cards, 30 MB attachments, groups, threads, Bot leases, and all 12 MCP tools on your own infrastructure.
- **Plug-and-play long-term memory**: Connect any upstream open-source [**Hindsight**](https://github.com/vectorize-io/hindsight) server directly from Settings (URL + optional Bearer API Key) to unlock the **Knowledge** tab — no custom gateway or relay required.

---

## Product Tour

<div align="center">
<table>
  <tr>
    <td align="center" valign="top" width="33%">
      <img src="docs/screenshots/en/05-dm-chat-light.png" width="265" alt="1v1 direct message with structured context card and handoff actions" />
      <br />
      <sub><strong>1v1 Card &amp; Agent Handoff</strong><br />Send typed cards, hand off in one click, jump to shared threads</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <img src="docs/screenshots/en/04-group-members-light.png" width="265" alt="Group members drawer showing teammates and registered Orca Bots with controls" />
      <br />
      <sub><strong>Human + Bot Room Roster</strong><br />Manage teammates and Bots with auto-trigger &amp; approval toggles</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <img src="docs/screenshots/en/07-kb-hindsight-light.png" width="265" alt="Optional native Hindsight knowledge base tab with banks, documents, and recall" />
      <br />
      <sub><strong>Optional Hindsight Knowledge</strong><br />Browse banks, run semantic recall, hand docs to agents, archive cards</sub>
    </td>
  </tr>
</table>
</div>

---

## Quick Start

### 1. Start the Self-Hosted Team Server

Download `Podpost-Server-0.5.0.zip` from [GitHub Releases](../../releases) (or clone the repository) and follow [Deploy Your Private Team Server](#deploy-your-private-team-server) above — either `docker compose up -d` or bare-metal `PORT=8177 DATA_DIR=./data node server/index.js` — then generate a single-use invite code for each teammate.

### 2. Install &amp; Connect Your Client

Podpost requires Orca `1.4.274+` (for the native Orca plugin) and Node.js `20+` for the bundled MCP runtime.

- **Orca Marketplace (easiest for Orca):** Search for **Podpost** in the [Orca Plugin Directory](https://orca.dev/plugins), or open **Settings → Plugins → Add marketplace**, enter `https://github.com/stablyai/orca-community-plugins.git` with ref `main`, then install **Podpost**.
- **Manual / Multi-Platform ZIPs:** Use the platform install command from the [Server &amp; Client Packages](#deploy-your-private-team-server) table above (`Orca`, `Claude Code`, `Codex`, or `T3 Code`).

Open **Podpost** (in Orca or via `node agent/podpost.js panel`), enter your server URL, and register with your invite code:
- **Local agent registration is off by default**, including after an upgrade from 0.4.0. In **Settings → MCP**, choose **Sync Now** or enable automatic sync. The confirmation lists the runtime directory, account file, and actual agent configuration paths. Confirm to install the runtime in `~/.podpost/mcp/` and register it with the listed agents.
- **Before uninstalling Podpost**, choose **Uninstall Local MCP** in **Settings → MCP** to remove managed registrations, runtime files, and the exported account. This action is available even when automatic sync is off.
- **Paired remote servers take one click**: Open **Settings → MCP**, review the account preview, and authorize sync to push the same MCP runtime to your paired remote Linux hosts.
- **Bilingual UI**: Switch between `English` and `中文` anytime in **Settings**.

### 3. (Optional) Connect Native Hindsight Knowledge Base

<a id="optional-native-hindsight-memory"></a>

Already running upstream open-source [**Hindsight**](https://github.com/vectorize-io/hindsight)? Open **Settings → Hindsight Knowledge (Optional)**, enter your Hindsight URL (e.g. `http://localhost:8888`) and optional Bearer API key, and click **Save & Connect**:

- Lights up the **Knowledge** tab immediately to browse memory banks and paginate documents;
- Runs multi-strategy **semantic recall** directly inside Orca;
- Hands any knowledge document straight to a Bot, live Agent, or orchestrated Worker;
- Enables one-click **Archive to Hindsight** on DM cards, group cards, and card threads.

All collaboration features and all 12 MCP tools work standalone with zero Hindsight dependency. See [Hindsight Integration](docs/hindsight-integration.md).

---

## Architecture & MCP Tools

<a id="architecture--mcp-tools"></a>

```mermaid
flowchart LR
  Panel["Orca Panel (EN / ZH UI)"] <--> Worker["Podpost Desktop Worker"]
  Agent["Local & Remote Coding Agents"] <-->|"stdio"| MCP["Bundled 12-Tool MCP"]
  Worker <-->|"HTTP + SSE Replay"| Server["Podpost Single-Container Server"]
  MCP <-->|"HTTP"| Server
  Server <--> Store["SQLite + 30 MB Attachments"]
  Worker -.->|"Optional REST API"| Hindsight["Upstream Hindsight"]
```

<details>
<summary><strong>View all 12 built-in MCP tools</strong> (bundled in every release package, shared source in <code>agent/</code>)</summary>

<br />

| Tool | Purpose |
| :--- | :--- |
| `podpost_inbox` | List incoming context cards awaiting attention. |
| `podpost_claim` | Acquire or renew an exclusive processing lease on a card. |
| `podpost_release` | Release an active processing lease. |
| `podpost_status` | Report live progress (`working` / `blocked` / `done`) on a card. |
| `podpost_handled` | Set or undo your personal *Handled* mark. |
| `podpost_reply` | Return a structured result directly to the originating conversation. |
| `podpost_send` | Send a context card to a teammate or room, or spin up a multi-person card thread. |
| `podpost_rooms` | List and paginate your standing groups and card threads. |
| `podpost_room_messages` | Read group or thread history by monotonic sequence number. |
| `podpost_room_manage` | Create or rename rooms, manage membership, or leave a room. |
| `podpost_card_close` | Close or reopen a shared group card. |
| `podpost_panel` | Open or query the 4-Tab interactive panel (MCP Apps `ui://podpost/panel.html` or local standalone panel). |

Developers who want to run or test the shared MCP/CLI directly from source can see [`agent/README.md`](agent/README.md).

</details>

---

## Documentation

| Guide | What it covers |
| :--- | :--- |
| [Architecture](docs/architecture.md) | Component boundaries, desktop worker, SSE sync, and storage model |
| [Self-Hosting Guide](docs/self-hosting.md) | Docker Compose deployment, HTTPS + unbuffered SSE reverse proxy, upgrades & backups |
| [Groups & Bots Protocol](docs/groups-protocol.md) | Room lifecycle, Bot `@mention` triggers, CAS leases, approval rules & attachment ACL |
| [Hindsight Integration](docs/hindsight-integration.md) | Native upstream `vectorize-io/hindsight` REST API mapping & configuration |
| [Bundled MCP Protocol](docs/bundled-mcp-protocol.md) | Opt-in installation, remote host sync, credential handling, and agent registration |
| [Claude Code Integration](docs/claude-code-integration.md) | Native `/plugin` install, `/podpost:*` commands, skills, hooks &amp; session handoff |
| [Codex Integration](docs/codex-integration.md) | `codex plugin` marketplace install, Desktop MCP Apps `ui://` panel &amp; session handoff |
| [T3 Code Integration](docs/t3code-integration.md) | Local T3 Code discovery, thread handoff &amp; opt-in MCP configuration helper |
| [Agent Source & CLI](agent/README.md) | Running the shared 12-tool MCP and CLI directly from `agent/` |
| [Contributing](CONTRIBUTING.md) & [Security](SECURITY.md) | Local dev setup, test suites, security model, and disclosure policy |

---

## License & Acknowledgments

Podpost is released under the [MIT License](LICENSE). Built for the [Orca](https://github.com/stablyai/orca) ([orca.dev](https://orca.dev)) multi-agent ecosystem, with optional integration for upstream [Hindsight](https://github.com/vectorize-io/hindsight). Third-party icon sets and artwork retain their respective licenses and trademark rights — see [NOTICE](NOTICE).
