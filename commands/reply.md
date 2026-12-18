---
description: Reply to an active Podpost card with a structured Re: result card and mark it handled
argument-hint: "<card-id> [summary or extra note]"
---

Send a structured `Re:` result card back to the originating teammate or room using `podpost_reply`, which also marks the original card handled and reports `done`.

## Steps

1. Identify the target card:
   - Use the card ID from `$ARGUMENTS` if provided, or the card most recently claimed in this session.
   - If the card ID is unclear, call `podpost_inbox` (`include_rooms: true`) and ask the user which card to reply to before posting.
   - Note whether the card belongs to a room (`room_id`) so `room_id` is passed to `podpost_reply`.
2. Draft a concise, high-signal `Re:` reply body in Markdown covering:
   - **Result**: Clear outcome (fixed, investigated, answered, or blocked).
   - **Details / Changes**: Key root causes, files touched, or decisions made.
   - **Verification**: Exact tests, commands, or checks run and their outcome.
   - **Follow-up** (if any): Remaining items or caveats.
   - Incorporate any custom summary or note provided in `$ARGUMENTS`.
3. Attach up to 4 relevant local files via `files` only if the user asked to include logs, patches, or artifacts.
4. Call `podpost_reply` with `{ id, text, ...(room_id ? { room_id } : {}), ...(files ? { files } : {}) }`.
5. Confirm the returned `messageId`, confirm the original card is marked handled and `done`, and mention any partial-warning fields if the server reported them.
