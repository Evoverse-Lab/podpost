---
name: podpost
description: Collaborate with teammates, rooms, and engineering Bots through Podpost context cards using the 11 built-in MCP tools. Use whenever the user asks to check their Podpost inbox, claim or handle a card, reply with a Re: result card, send a context card to a teammate or group, browse rooms/threads, close a shared card, or prepare engineering context for knowledge-base archiving.
---

# Podpost Agent Collaboration Skill

Podpost moves structured engineering context (`Info` and `Todo` cards + up to 4 attachments) between teammates, rooms, and coding agents through a self-hosted collaboration server and 11 built-in MCP tools.

## Available MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `podpost_inbox` | List incoming unhandled DM and room cards (`include_rooms: true` by default). |
| `podpost_claim` | Acquire or renew an exclusive 10-minute lease on a card (`id`, optional `room_id`). |
| `podpost_release` | Release your active processing lease when stopping or handing off (`id`, optional `room_id`). |
| `podpost_status` | Report live state: `working`, `done`, `failed`, or `context` (`id`, `state`, optional `note`, `room_id`). |
| `podpost_handled` | Set or undo your personal *Handled* mark (`id`, optional `undo`, `room_id`). |
| `podpost_reply` | Post a structured `Re:` result card back to the sender/room, mark handled, and report `done`. |
| `podpost_send` | Send a new `info` or `todo` card to a DM (`to`), an existing room (`room_id`), or a new multi-person thread (`to_list`). |
| `podpost_rooms` | List and paginate standing groups (`group`) and card threads (`thread`), with optional `unread_only`. |
| `podpost_room_messages` | Read room history by monotonic sequence (`after_seq` / `before_seq`, `limit`). |
| `podpost_room_manage` | Create/rename rooms, add/remove members, or leave a room. |
| `podpost_card_close` | Close or reopen a shared group card (`room_id`, `id`, optional `reopen: true`). |

## Standard Card Processing Workflow

Follow this lifecycle whenever processing a Podpost card:

1. **Discover**
   - Call `podpost_inbox` (`include_rooms: true`) to retrieve open incoming cards.
   - For room context, inspect recent thread messages with `podpost_room_messages` (`room_id`) so you do not miss follow-up corrections.
   - Keep track of whether the card has a `roomId` / `room_id`; every subsequent call on a room card **must** include `room_id`.

2. **Claim Exclusively**
   - Call `podpost_claim` with `{ id, ...(room_id ? { room_id } : {}) }` before doing substantial work.
   - If another agent currently holds the lease (conflict error), do **not** duplicate work — inform the user who holds the lease and wait for guidance.
   - For long tasks (> 8 minutes), call `podpost_claim` again to renew the lease.

3. **Report Live Status**
   - Call `podpost_status` with `state: "working"` and a concise `note` describing what you are investigating or implementing.
   - If the card is purely informational background and requires no reply, report `state: "context"` (or mark handled with `podpost_handled` when done reading).
   - If you hit a blocker or cannot finish, report `state: "failed"` with a clear reason and call `podpost_release` so another agent or teammate can take over.

4. **Execute & Verify**
   - Perform the requested investigation, code change, review, or command execution in the local workspace.
   - Verify results with concrete tests or checks before replying.

5. **Return a Structured `Re:` Result Card**
   - Call `podpost_reply` with `{ id, text, ...(room_id ? { room_id } : {}) }` (and optional `files`, max 4).
   - `podpost_reply` automatically sends the `Re:` result card to the originating DM or room, marks the original card as handled for you, and reports `done`.
   - Structure `text` cleanly in Markdown:
     - **Outcome**: One-line summary of the answer or change.
     - **Details**: Root cause, key files/symbols, or concrete findings.
     - **Verification**: Commands/tests executed and their results.
     - **Next Steps / Caveats**: Only if follow-up action is needed.
   - For shared group cards that you authored and are fully resolved, close the shared task with `podpost_card_close`.

## Sending Context Cards Proactively

When sharing conclusions, debugging traces, or follow-up tasks with teammates or rooms:

- Pick **exactly one** destination in `podpost_send`:
  - `to`: 1v1 DM to a teammate username.
  - `room_id`: An existing standing group or card thread.
  - `to_list`: Start an atomic multi-person card thread with multiple teammates/bots.
- Choose `kind`:
  - `"todo"` when asking someone to review, fix, approve, or investigate.
  - `"info"` when sharing verified findings, release notes, or architectural summaries.
- Use concise titles, scannable Markdown, focused tags, and at most 4 attachments (`files`).

## Archiving Reusable Knowledge

When a card or thread produces lasting engineering knowledge (root-cause postmortems, architecture decisions, runbooks, release checklists):

- Format the final `Re:` reply or `info` card with a clear title, problem statement, verified solution, and tags (for example `postmortem`, `architecture`, `runbook`).
- Remind the user they can one-click **Archive to Hindsight** from the Podpost panel (`/podpost:panel`) to persist the card or thread into their team's optional Hindsight knowledge bank.

## Safety & Etiquette

- **Never** print or transmit credentials, `PODPOST_TOKEN`, or contents of `~/.podpost/config.json` / `~/.podpost/plugin-account/account.json`.
- **Never** trigger cascading Bot loops: when replying inside a room on behalf of a Bot or automation, do not `@mention` other Bots unless the user explicitly asks.
- Always release your lease (`podpost_release`) if a task is cancelled before completion.
