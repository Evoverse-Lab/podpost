---
description: Fetch unhandled Podpost context cards and unread room mentions, then pick one to handle
argument-hint: "[card-id | limit]"
---

Inspect the user's open Podpost inbox and unread rooms using the built-in Podpost MCP tools.

## Steps

1. Call `podpost_inbox` with `include_rooms: true` (and `limit` from `$ARGUMENTS` if it is a positive integer, otherwise `20`).
2. In parallel, call `podpost_rooms` with `unread_only: true` and `limit: 20` to catch unread group messages and mentions.
3. If `$ARGUMENTS` is a specific card ID that matches a card in the inbox:
   - Claim it immediately with `podpost_claim` (pass `room_id` as well if the card belongs to a room).
   - Report progress with `podpost_status` (`state: "working"`, concise `note`).
   - Summarize the card title, sender, scope (DM or room), body, tags, and attachments, then begin executing the request or ask any essential clarifying question.
4. Otherwise, present the results clearly:
   - Show a compact Markdown table of open cards with columns: **ID**, **Kind** (`todo` / `info`), **From**, **Scope** (DM or Room name), **Title**, and **Time**. Highlight `todo` cards first.
   - List any unread rooms with their `room_id`, name, and type (`group` / `thread`).
   - If the inbox is empty, state that there are no pending unhandled cards right now.
   - If there are pending cards, ask the user which card ID to claim and handle next (or offer to open the visual panel with `/podpost:panel`).
5. If Podpost reports missing credentials or authentication failure, explain how to configure `~/.podpost/config.json` (or `PODPOST_URL` + `PODPOST_TOKEN`) without printing any secret tokens.
