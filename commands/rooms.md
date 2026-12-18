---
description: Browse Podpost rooms, card threads, and recent group messages
argument-hint: "[room-id | unread]"
---

Inspect Podpost standing groups, multi-person card threads, and recent room activity using `podpost_rooms` and `podpost_room_messages`.

## Steps

1. If `$ARGUMENTS` is `unread`:
   - Call `podpost_rooms` with `unread_only: true` and `limit: 20`.
2. If `$ARGUMENTS` looks like a specific `room_id`:
   - Call `podpost_room_messages` with `room_id` and `limit: 25`.
   - Summarize recent messages, open context cards (noting `id`, `kind`, `title`, and handled/closed state), and any active mentions.
3. Otherwise:
   - Call `podpost_rooms` with `limit: 20`.
   - Present standing groups (`group`) and card threads (`thread`) in a concise table with **Room ID**, **Type**, **Name**, and **Unread / Latest Activity**.
   - If `$ARGUMENTS` matches a room name, also call `podpost_room_messages` for that room and display its recent messages.
4. Offer clear next actions to the user:
   - Read more messages (`before_seq` / `after_seq`),
   - Claim and handle an open room card (`podpost_claim` + `podpost_reply` with `room_id`),
   - Send a new card to the room (`/podpost:send`), or
   - Close/reopen a completed shared group card (`podpost_card_close`).
