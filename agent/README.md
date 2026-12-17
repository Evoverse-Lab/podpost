# Podpost CLI and MCP

The Orca plugin includes this Node.js 20+ CLI and stdio MCP runtime. Its eleven tools use the team's self-hosted Podpost service over HTTP(S). The runtime has no npm dependencies.

## Connect

Install the extracted `Podpost-0.4.1.zip` directory in Orca and open Settings → MCP. Review the runtime, account and agent configuration paths, then approve a one-time sync or automatic updates. In MCP settings, select a paired remote host and approve the account sync to install it there. Reconnect a running Agent after installation. For manual registration, use the absolute path to Node as the command and the expanded absolute path to `~/.podpost/mcp/mcp.js` as its sole argument.

For development or debugging, run the shared sources from the repository root.

```sh
node agent/bin/podpost.js doctor --json
node agent/mcp.js
```

For a manually configured client, provide `PODPOST_URL` and `PODPOST_TOKEN` from a Podpost account. Environment variables take precedence over `~/.podpost/config.json` (lowercase keys). Optional `PODPOST_AGENT`, `PODPOST_HOST` and `PODPOST_WORKSPACE` identify a processing target. A desktop credential can be reused when the configured endpoint and owner match it. Keep tokens out of shell history and shared configurations. Account selection and permissions are documented in the repository under `docs/agent-account-upgrade.md`.

## Handle a card

```sh
node agent/bin/podpost.js inbox --json
node agent/bin/podpost.js claim "$card_id"
node agent/bin/podpost.js status "$card_id" --state working --note 'Checking the release'
node agent/bin/podpost.js reply "$card_id" --text 'Checks passed'
```

Use `--room-id "$room_id"` with a room card. A successful reply goes to the original conversation and marks the card handled. Use `send --to bob` for a DM, `send --room-id` for an existing room, or `send --to-list '["alice","bob"]'` to start a thread. Each send takes `--kind info|todo` and `--title`; use `--file` for attachments. Server membership and leases apply to CLI and MCP equally.

| MCP tool | CLI command |
| --- | --- |
| `podpost_inbox` | `inbox` |
| `podpost_claim` | `claim` |
| `podpost_release` | `release` |
| `podpost_status` | `status` |
| `podpost_handled` | `handled` |
| `podpost_reply` | `reply` |
| `podpost_send` | `send` |
| `podpost_rooms` | `rooms` |
| `podpost_room_messages` | `room-messages` |
| `podpost_room_manage` | `room-manage` |
| `podpost_card_close` | `card-close` |

`whoami --json` reports the selected configuration; `doctor --json` checks server health. The desktop provides optional Hindsight knowledge actions. See `docs/agent-api.md` in the repository for request conventions.
