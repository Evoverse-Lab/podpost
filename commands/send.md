---
description: Package findings, diffs, or proposals into a Podpost Info/Todo context card and send it
argument-hint: "<teammate-or-room> [info|todo] [title]"
---

Create and send a structured Podpost context card (`info` or `todo`) from the current session's investigation, diff summary, or technical proposal using `podpost_send`.

## Steps

1. Determine the destination (exactly one of the three destination forms required by `podpost_send`):
   - **Direct message (`to`)**: A single teammate's username.
   - **Existing room (`room_id`)**: A standing group or card thread ID (call `podpost_rooms` if the user gave a room name instead of an ID).
   - **New card thread (`to_list`)**: A list of multiple recipients (usernames or bots) to spin up a dedicated multi-person card thread atomically.
   - If the destination is not clear from `$ARGUMENTS` or recent context, ask the user who or which room should receive the card before sending.
2. Choose card metadata:
   - `kind`: `"todo"` when requesting action/review/investigation from the recipient, or `"info"` for sharing conclusions, status updates, or architecture notes.
   - `title`: Concise, scannable subject line.
   - `content`: Clean Markdown with clear sections (Context, Findings / Proposal, Action Needed or Next Steps). Keep it grounded in verified facts from this session.
   - `tags`: Short, lowercase tags when helpful (e.g., `["bugfix", "backend"]`).
   - `files`: Optional array of up to 4 local file paths if the user wants to attach logs, traces, or diagrams.
   - For room destinations, include `assignees` or `mentions` only if requested.
3. Call `podpost_send` and report the returned `messageId` (and `roomId` if a room or new thread was used).
