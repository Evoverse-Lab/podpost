# Optional Hindsight integration

Podpost uses its self-hosted server for accounts, messages, rooms, attachments, Bot work, hidden conversations, and SSE. The Worker can also connect directly to a user-provided [Hindsight](https://github.com/vectorize-io/hindsight) instance for document browsing, semantic search, Agent handoffs, and explicit archives. Podpost works without a knowledge service.

## Settings and session contract

Podpost sign-in uses `session.login({url, username, password})`. Invitation registration uses `session.register({url, username, password, inviteCode})`. Each returns `{ok:true, username}`. `session.test({url})` probes the Podpost server and returns `{ok:true, api, capabilities?}`. Saved Podpost settings still appear as `serverUrl` in `SessionState`, with `backend: 'lite'` once configured and `backend: null` before setup. Authenticate and check the SSE state separately from feature support.

`SessionState.hindsight` is always present. Its fields are `configured`, `connected`, `url` (string or null), `hasApiKey`, and optional `bankCount` and `lastError` (string or null). An unconfigured instance has `configured: false`, `connected: false`, `url: null` and `hasApiKey: false`. The status reports whether a configuration is saved and whether the Worker has successfully checked the health and bank endpoints with that configuration. A failed check of a saved instance clears `connected` and reports a redacted error. A healthy instance may have zero banks.

| Worker request | Input | Output and behavior |
| --- | --- | --- |
| `hindsight.get` | No input | `HindsightStatus`, the latest status snapshot |
| `hindsight.test` | `{url, apiKey?, useSavedApiKey?}` | `{ok, bankCount?, error?}`, a probe without changes to saved settings |
| `hindsight.configure` | `{url, apiKey?, keepSavedApiKey?}` | `SessionState` after saving the new configuration and checking its connection |
| `hindsight.disconnect` | No input | `SessionState` after clearing the saved configuration and its API key |

A nonempty `apiKey` in a test or save request is used for that request. Omit the key and set the corresponding reuse flag to true to use a saved key. Reuse requires the same normalized base URL and an existing key. An explicit key and a true reuse flag are mutually exclusive. With neither a key nor a reuse flag, the request is unauthenticated. Saving an unauthenticated configuration clears the prior key. An invalid URL or failed probe returns `{ok:false,error}` from `hindsight.test`. For `hindsight.configure`, invalid input and credential storage errors reject the request and leave the previous configuration active. A saved endpoint can be offline. Its status then reports `connected: false` and a redacted `lastError`.

The Worker accepts an absolute HTTP(S) base URL and preserves a reverse proxy path prefix. It rejects URL credentials, query strings, and fragments, and encodes each path variable as one segment without changing case. An optional API key goes only in `Authorization: Bearer <apiKey>` on requests to that base. The Worker stores it separately from the Podpost login token in the host's credential store and never returns it in IPC, diagnostics, agent handoffs, or API URLs. Reject redirects to a different origin before forwarding credentials. Requests to an unauthenticated local instance omit the authorization header. A Hindsight failure does not prevent Podpost login, SSE, or message delivery.

The Podpost session capability keys `dm`, `cards`, `attachments`, `rooms`, `botTriggers`, `hiddenConversations`, `selfCopy`, and `inviteRegister` are true. `selfCopy` means the same persisted sent history is available on the user's devices. The compatibility flag `selfCopySplit` is false. `knowledge` and `archives` each equal `hindsight.configured`. The Panel can show the knowledge controls while a saved instance is temporarily unreachable and use `connected` and `lastError` to show its current status. A successful configure or disconnect and changes to the saved connection's health invalidate the session through `session.changed`. The Panel clears bank, search, document, and archive-target caches when the configured instance changes.

## Native REST API

Append the following paths to the configured base URL. Hindsight serves these routes under the `default` tenant. The tenant segment is independent of the selected bank ID. Send `Accept: application/json` and use `Content-Type: application/json` on POST. Test the service with `GET /health` followed by the bank list so an authentication error cannot be mistaken for a healthy integration.

| Operation | Method and path | Request and response |
| --- | --- | --- |
| Health | `GET /health` | No body. The probe requires an HTTP success response. |
| Banks | `GET /v1/default/banks` | No body. Accept an array, `{banks:[...]}`, or `{items:[...]}`. Return the count of valid distinct banks in a probe result. |
| Documents | `GET /v1/default/banks/{bank_id}/documents?limit={limit}&offset={offset}` | Nonnegative offset and positive limit. Read `{items,total,limit,offset}`. |
| Document | `GET /v1/default/banks/{bank_id}/documents/{document_id}` | Read the document object and its `original_text`, `content`, `document_metadata`, `tags`, `created_at`, `updated_at`, and `memory_unit_count` when present. |
| Semantic recall | `POST /v1/default/banks/{bank_id}/memories/recall` | `{query, budget?, max_tokens?}`. Read the ranked list from `results` or `memories`. Omit optional tuning fields to use server defaults. |
| Retain | `POST /v1/default/banks/{bank_id}/memories` | `{items:[{content, document_id, context, metadata, tags}], async:false}`. Report success after the server accepts the synchronous retain. |

Distinguish an authenticated empty bank list from an unreadable response. Report 401 or 403 as an authorization error, timeouts or 5xx as service unavailability, and malformed successful responses as invalid Hindsight responses. The document detail RPC returns `{memory:null}` on HTTP 404. Keep error messages free of request headers, response bodies, and keys. Each 404 on a bank-specific list, recall, or retain indicates a missing bank and is surfaced as an error.

## Mapping to existing knowledge requests

- **`kb.banks`** maps each distinct nonempty `bank_id` (or `id`) to `Bank.id`. Use the supplied `name` or fall back to the bank ID. Copy a description or numeric count when provided. Carry a write permission only if the response states it. Banks without known write permissions can be selected for archives, with the retain response deciding whether the caller can write.
- **`kb.page`** maps documents to `KbMemory` with the document ID and selected bank ID. Use `document_metadata.title`, a Markdown heading on the first nonempty line, then the document ID for the title. Form a short snippet from `content` or `original_text` and retain the upstream order. With no filters, use the returned offset, item count, and total to determine `hasMore`. The portable request only requires `limit` and `offset`. When the caller passes tags or a date range, apply those filters to documents before counting the visible offset. All selected tags must match. Date filters use the document timestamp and include both selected dates. Compute `hasMore` by finding an additional matching document and return `total: null` until the matching total is known. Tag chips may be derived from a recent sample.
- **`kb.get`** returns the complete `original_text ?? content` without truncation. Reuse the title and snippet rules and map `document_metadata`, `updated_at`, and `memory_unit_count` to optional `documentMetadata`, `updatedAt`, and `memoryUnitCount`. Preserve tags as strings. Use `created_at` for `at`, falling back to `updated_at` and then 0. Convert ISO timestamps to epoch milliseconds, and omit optional fields that the service does not supply.
- **`kb.search`** sends the nonempty query to a single bank, then preserves relevance order. Map a recalled excerpt's text to `snippet`. If it has a `document_id`, use that ID for document lookup and keep only the highest-ranked hit per document. If it lacks a document ID, use its memory ID, set `hasDocument: false`, and show the excerpt without offering document detail or handoff. Never pass a memory unit ID to the document endpoint.

When the optional `bank` argument is omitted from browse or search, use the visible bank named by the ID `default`, or the sole visible bank. Ask the caller to choose a bank if several other banks are visible. For an empty directory, return an empty result. When Hindsight is unconfigured, knowledge and archive requests fail with a configuration error and make no Hindsight request.

## Handoff and archive

For a document handoff, the Panel loads the full document through `kb.get`, then passes the document body and existing `kbSource: {bankId, bankName, docId, docTitle}` metadata to the selected Agent handoff. A chosen Podpost colleague is an optional `replyToPeer`, separate from document provenance. The handoff may include document content. Credentials and service connection details stay in the Worker.

- `card.archive({id, bank})` retains a signed-in user’s direct-message card using the stable document ID `podpost:dm:card:<id>`. The desktop asks the user to choose the destination bank.
- `rooms.cardArchive({roomId, cardId, bank})` reads the authorized Podpost card and retains its title and body as one Markdown document in the chosen bank. Use the stable `document_id` pattern `podpost:room:<roomId>:card:<cardId>`. Set `context` to the card title, preserve its tags, and use string-valued metadata for the title and source IDs.
- `rooms.threadArchive({roomId, bank})` reads an authorized card thread through its captured last sequence and retains the visible messages in ascending sequence order as one Markdown document. It uses `podpost:room:<roomId>:thread` as `document_id`, the thread title as `context`, the tag `podpost-archive`, and string-valued metadata for title and room ID. Include visible text and card bodies. Attachment payloads stay in Podpost.

All three archive actions return `{ok:true}` when Retain completes. Stable document IDs let a retry or re-archive address the same document in the same bank. These explicit actions copy content to the chosen Hindsight instance. They do not modify room state, mark a card handled, or send a message.

An AI Agent can also connect directly to Hindsight MCP by configuring the native endpoint `/mcp/{bank_id}/` under its Hindsight base URL, with a separate bearer credential when required. Podpost's bundled MCP continues to operate against the Podpost server.
