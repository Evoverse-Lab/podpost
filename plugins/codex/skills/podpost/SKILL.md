---
name: podpost
description: Collaborate with teammates via Podpost context cards, group Rooms, and the embedded workspace panel. Use when checking pending team cards, claiming or updating task status, replying with structured Re: result cards, opening the Podpost panel, or coordinating in Podpost Rooms.
---

# Podpost Collaboration for Codex

Podpost connects Codex sessions to your team's self-hosted async context cards and group Rooms through the bundled `podpost` MCP server.

## Core Workflow

1. **Inspect pending cards**
   - Call `podpost_inbox` (pass `include_rooms: true` to include group Room cards alongside direct messages).
   - If the user wants the visual workspace inside Codex, call `podpost_panel` (renders `ui://podpost/panel.html` via MCP Apps when supported), or launch the standalone persistent 4-Tab desktop panel with `podpost panel`.

2. **Claim before editing**
   - Before working on a task card, call `podpost_claim` with `{ "id": "<card_id>" }` (include `room_id` for a group card) to hold an exclusive 10-minute lease and avoid duplicate work across agents.
   - Immediately report progress via `podpost_status` with `{ "id": "<card_id>", "state": "working", "note": "<short plan>" }`.

3. **Execute & verify in the workspace**
   - Carry out the code change, debugging, review, or research in the current repository.
   - Run relevant tests or checks before replying.

4. **Send a structured `Re:` result card**
   - When finished, call `podpost_reply` with `{ "id": "<card_id>", "text": "<structured summary>" }` (add `room_id` for group cards, and optional `files` for up to 4 attachments).
   - `podpost_reply` automatically sends a `Re:` result card (`kind=info`, `agent-result` tag), marks the original card handled, and reports `done`.
   - Keep the reply structured and concise:
     - **Conclusion / Result**: what was fixed or decided.
     - **Changes / Evidence**: key files changed or verification commands run.
     - **Follow-ups**: any remaining risks or next actions.

5. **Handle failures or context-only cards cleanly**
   - If blocked or unable to complete, report `podpost_status` with `state: "failed"` and a clear `note`, then call `podpost_release` so another teammate or agent can take over.
   - If a card is informational background only (for example a `Re:` reply handed in as context), do not send a redundant reply unless explicitly asked; optionally call `podpost_status` with `state: "context"`.

## Group Rooms & Proactive Cards

- List joined rooms and threads: `podpost_rooms` (`room_type: "group" | "thread"`, `unread_only: true`).
- Read recent room history: `podpost_room_messages` (`room_id`, `after_seq` / `before_seq`, `limit`).
- Send a new card to a teammate (`to`), an existing room (`room_id`), or a new thread (`to_list`): `podpost_send` with `kind: "info" | "todo"` and `title`.
- Close or reopen a group card: `podpost_card_close` (`room_id`, `id`, `reopen`).
- When replying inside a group `@Bot` trigger, do **not** `@`-mention other Bots in your reply to avoid recursive bot loops.
