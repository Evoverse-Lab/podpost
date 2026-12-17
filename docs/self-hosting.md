# Self-hosting Podpost

Run the following from the repository root. Docker Compose builds the Node.js 24 image and mounts a named volume at `/data`. The default stack contains one Podpost service. API 2 includes DMs, rooms, card threads, attachments, Bot leases and authenticated SSE.

```sh
docker compose config -q
docker compose up -d --build
docker compose ps
curl -fsS http://localhost:8177/api/health
docker compose exec podpost node /app/server/index.js invite --note "alice"
```

Give teammates the server URL and an invite. They install the Orca client from `Podpost-0.4.1.zip`, which includes the Agent MCP runtime. [Desktop installation](../README.md)

Each invite can register one account. Set up HTTPS for team access, pass authentication headers, disable buffering on the SSE route and allow long-lived HTTP connections. Existing users sign in with their username and password. The alternate entry point `docker compose --project-directory . -f server/docker-compose.yml up -d` uses the same root project and volume with Compose 2.20+. Keep using the same project name and volume when upgrading.

## Optional Hindsight deployment

Deploy a native Hindsight instance separately using the upstream quick start, or use an existing installation. Configure its API endpoint, required credentials and permitted bank in the desktop plugin. Podpost's default Compose stack stays a single container. Running both services on one machine is supported; clients must be able to reach their respective endpoints. [Hindsight installation](https://github.com/vectorize-io/hindsight) · [Desktop configuration](hindsight-integration.md)

## Back up and upgrade

Back up the entire Podpost data volume while writes are stopped. Preserve the SQLite database, any WAL files and the attachment files together. Recreate the Podpost container against that same volume and check the health response and a previously sent message. The server applies its schema migrations on startup. Hindsight storage and backups are managed independently. [Backup commands and HTTP API](../server/README.md)
