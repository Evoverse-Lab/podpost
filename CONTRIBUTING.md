# Contributing to Podpost

Exercise chat, cards and room permissions against the self-hosted server. Describe the user-visible behavior, supported client versions and test evidence in your pull request. Use fictional accounts and disposable storage for examples and tests. Report security issues through the private channel in [SECURITY.md](SECURITY.md).

## Repository map

| Path | Responsibility |
| --- | --- |
| `src/worker.ts`, `src/backend.ts`, `src/panel/` | Orca Worker, service connection and shared desktop UI |
| `src/protocol.ts` | Typed Panel/Worker contract and room data |
| `agent/` | Dependency-free CLI and stdio MCP for the Podpost server |
| `server/` | Single-process Lite HTTP, SQLite, file storage and SSE |
| Optional Hindsight integration | Independent desktop connection for bank browsing, semantic recall, document handoff and archive |
| `scripts/`, `verification/` | Release packaging, browser and cross-component verification |

For a protocol change, update its documentation, implementation and contract tests in the same change. Keep stable message IDs, replay behavior and backend authorization checks intact. [Room protocol](docs/lite-rooms-protocol.md) · [Knowledge extension](docs/hindsight-integration.md)

## Development environment

Use Node.js 24 for the full suite (the installed MCP also supports Node 20+), npm, Git, and Orca 1.4.274+ with its CLI on PATH. Run `npm ci` at the repository root. Generate the local Orca type declarations with `orca plugin types .` when setting up a new checkout.

## Run the suites

Run from the repository root with no production credentials. The server and MCP suites create temporary databases and accounts.

```sh
orca plugin check .
orca plugin test .
TMPDIR=/tmp orca plugin test .
npm --prefix agent test
node --test server/test/podpost.test.js
node --test scripts/pack-release.test.mjs
./node_modules/.bin/tsc --noEmit --types orca,orca-host,orca-frame,orca-worker,orca-services,orca-testing,node
```

For browser verification, install Chrome and make `esbuild` and `puppeteer-core` available to Node. They can live outside the project. Set `CHROME_BIN` if Chrome is installed in a nonstandard location.

```sh
tool_dir=$(mktemp -d)
npm install --prefix "$tool_dir" esbuild puppeteer-core
NODE_PATH="$tool_dir/node_modules" node verification/groups-ui.browser.cjs
node verification/lite-groups-e2e.mjs
```

The browser suite covers 280, 320 and 480 px in light and dark themes. The group end-to-end suite uses an Orca test loader and loopback services. Set `ORCA_TEST_REGISTER` to the installed `orca-test-register.mjs` if auto-discovery cannot locate it.

## Build the plugin ZIP

Use an empty destination and a committed source revision. The release command uses Node.js, the Orca CLI, Git, zip and unzip.

```sh
npm run release -- --out /tmp/podpost-release
```

The output directory contains only `Podpost-<version>.zip`. Verification compares the 13 bundled MCP files and legal notices with the selected commit, checks the extracted plugin with Orca, runs its CLI and discovers all eleven tools over stdio. Keep the plugin and bundled runtime versions aligned. Review licenses for new assets and list their attribution in [NOTICE](NOTICE).
