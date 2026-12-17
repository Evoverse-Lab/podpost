# Podpost architecture

| Component | Owns |
| --- | --- |
| Orca panel and Worker | Chat UI, account selection, local cache, Agent handoff and MCP installation |
| Bundled Agent CLI and stdio MCP (`agent/`) | Eleven collaboration actions on behalf of the signed-in member |
| Podpost server (Node.js 24) | Identity, permissions, messages, room membership, attachment binding, leases and per-user SSE events |
| Optional Hindsight | Knowledge banks, semantic recall, document reads and retained card content |

## Following a card

1. The Worker or MCP generates a message ID. For a room attachment it uploads parts and stages the attachment against the intended room and message.
2. The server validates the account and its current membership, commits the message, binds the files, assigns its room sequence number and persists notification events. An identical retry with the same ID reuses the committed result. A changed payload conflicts.
3. The Worker receives an SSE update and reads the authorized history. A disconnected device resumes from its event cursor. If retention has expired it refreshes from a baseline.
4. An Agent claims the card and reports progress. Personal handling, execution leases and the shared open/closed state are independent. A room Bot requires a structured mention and an eligible trigger. Its execution lease and stable reply ID coordinate competing devices. [Room protocol](lite-rooms-protocol.md)

## Optional knowledge

The Worker connects to Hindsight independently of the Podpost server. The user chooses a bank to search, a document to hand off, or a card to archive. An archive creates a separately retained record with the bank's access and retention settings. Podpost messages and attachments remain in the collaboration store. A knowledge outage leaves collaboration available. [Hindsight integration](hindsight-integration.md)
