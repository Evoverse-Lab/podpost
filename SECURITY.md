# Security and privacy

## Report a vulnerability privately

On the upstream repository, select **Security → Report a vulnerability** to open a private advisory with the maintainers. If the host does not offer private advisories, use a maintainer's private contact on their hosting profile to request a secure channel. Keep technical details out of public issues until the report has been assessed.

Include the affected version, component, expected access boundary and the behavior you observed. Use disposable accounts and redact credentials, SSH details, invitation codes, private messages, files and personal paths. A message ID or timestamp from an isolated reproduction can help maintainers trace a report. If a live credential was exposed, have its issuer invalidate it.

## What leaves the desktop

- Contact initials and colors are computed locally from the member name. Bundled Agent brand marks are rendered locally. Generating an avatar does not contact an external image service.
- Messages, cards, files, read state and processing receipts go to the configured backend. Room members can read room history and bound attachments while they have access. Removing a member restricts subsequent requests. It cannot recall bytes already downloaded.
- A handoff sends the selected context to the chosen Orca workspace, Bot or Agent. Its host and model provider can process that content under their own policies. If Hindsight is configured, archiving a card makes a copy in the selected knowledge bank, subject to that bank's readers and retention.
- Authenticated SSE runs in the Podpost server. Configure HTTPS on its public endpoint. The optional desktop Hindsight connection uses its own URL and credentials; its operator controls access to retained documents.

## Credentials and remote machines

The desktop Worker uses Orca's secrets API and the OS keyring. When the keyring is locked, unlock it and use **Reload credentials**. The local MCP needs its own usable credential. The Worker writes it atomically to `~/.podpost/plugin-account/account.json`. Unix enforces a private directory and file (0700/0600). On Windows the Worker and MCP check the owner and NTFS access controls. Processes running as the same system user can access this account. Exclude it from shared backups, support bundles and source control.

Remote SSH sync is off by default. The preview identifies the paired environment, SSH identity, system user, account and one-time or automatic scope. Confirm that target before authorizing credential delivery. Turning off automatic sync clears the distributed account, while removing a target also removes Podpost-managed registrations and files. If a target is offline, the Worker records a pending cleanup (tombstone) and retries when it can reach the same target. Until cleanup succeeds, the old credential can still exist there. Revoke it at the server if the host is lost. Before uninstalling the plugin, clear remote targets and check their cleanup state. [MCP installation and remote consent](docs/bundled-mcp-protocol.md)

## Operator retention

| Store | Retention and operator responsibility |
| --- | --- |
| Podpost SQLite and attachment volume | Committed messages, cards, membership data and bound files persist in the data volume. Unclaimed uploads and abandoned parts are eligible for cleanup after 24 hours. SSE replay events are kept for seven days, after which an old cursor requires a baseline refresh. |
| Podpost identity | Stores salted scrypt password hashes and digests of invite codes and session tokens. Logout invalidates the corresponding server session. Protect the volume and backups with host access controls. |
| Optional Hindsight | Its operator controls bank permissions, credentials, backups and deletion. Archiving writes selected card content to that bank. |
| Desktop and Agents | Orca direct-message cache and pending sends are stored per device and account in private files under `~/.podpost/orca-inbox/`. A desktop cache, an Agent transcript, a downloaded file and an archived knowledge document are separate copies. Coordinate deletion and retention with their respective operators. |

Use encrypted transport off the local machine, limit access to persistent volumes, and take consistent database and file backups. Configure access-log redaction on the reverse proxy and services, including authorization headers, MCP sessions and message bodies.
