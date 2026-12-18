#!/usr/bin/env node
'use strict'

// Convenience CLI entrypoint (`node agent/podpost.js ...`), delegating to the
// canonical CLI in `agent/lib/cli.js` (including `podpost panel`).
const { main } = require('./lib/cli')

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code },
  (error) => {
    process.stderr.write(`podpost: ${error?.message || error}\n`)
    process.exitCode = 1
  }
)
