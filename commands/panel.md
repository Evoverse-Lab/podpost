---
description: Launch or open the local Podpost 4-Tab visual collaboration panel
argument-hint: "[--port <port>] [--no-open]"
---

Launch or open the local Podpost visual panel (Inbox, Rooms, Knowledge, Settings) so the user can browse cards, hand off tasks to Claude Code sessions, and manage rooms.

## Steps

1. Locate the Podpost CLI entry point inside the plugin directory:
   - First check `${CLAUDE_PLUGIN_ROOT}/agent/podpost.js`, then `${CLAUDE_PLUGIN_ROOT}/agent/bin/podpost.js`, and finally a globally installed `podpost` binary on `PATH`.
2. Run the panel launcher command without blocking the conversation indefinitely (pass through any valid flags from `$ARGUMENTS` such as `--port <port>` or `--no-open`):
   - `node "${CLAUDE_PLUGIN_ROOT}/agent/podpost.js" panel $ARGUMENTS` (if `${CLAUDE_PLUGIN_ROOT}/agent/podpost.js` exists), or
   - `node "${CLAUDE_PLUGIN_ROOT}/agent/bin/podpost.js" panel $ARGUMENTS` (if `${CLAUDE_PLUGIN_ROOT}/agent/bin/podpost.js` exists).
3. Report the local panel URL and status concisely once it starts (or confirm the existing panel instance if it is already running).
4. If the installed CLI does not yet recognize the `panel` subcommand, report its `--version` output clearly and guide the user to either upgrade Podpost to `v0.5.0+` or use `/podpost:inbox`, `/podpost:rooms`, `/podpost:send`, and `/podpost:reply` directly via the built-in MCP tools.
