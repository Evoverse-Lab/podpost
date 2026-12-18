#!/usr/bin/env node
// Zero-dependency launcher for Podpost's stdio MCP server inside a Codex plugin.
// Resolves agent/mcp.js from (1) PODPOST_MCP_PATH, (2) repo checkout,
// (3) local/git Codex marketplace root, or (4) ~/.podpost/mcp/mcp.js.

import { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

function isRegularFile(filePath) {
  if (!filePath) return false
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function unescapeTomlString(raw) {
  if (raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1)
  }
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw)
    } catch {
      return raw.slice(1, -1)
    }
  }
  return raw.trim()
}

function marketplaceRootsFromCodexConfig(codexHome) {
  const roots = []
  const configPath = join(codexHome, 'config.toml')
  let text = ''
  try {
    text = readFileSync(configPath, 'utf8')
  } catch {
    return roots
  }
  let inPodpostMarketplace = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const section = /^\[([^\]]+)\]$/.exec(line)
    if (section) {
      const name = section[1].trim()
      inPodpostMarketplace = name === 'marketplaces.podpost' || name === 'marketplaces."podpost"'
      continue
    }
    if (!inPodpostMarketplace) continue
    const match = /^source\s*=\s*(.+)$/.exec(line)
    if (!match) continue
    const candidate = unescapeTomlString(match[1].trim())
    if (candidate && isAbsolute(candidate)) {
      roots.push(candidate)
    }
  }
  return roots
}

export function resolveMcpEntry(options = {}) {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const scriptDir = options.scriptDir ?? __dirname
  const codexHome = env.CODEX_HOME && env.CODEX_HOME.trim()
    ? env.CODEX_HOME.trim()
    : join(home, '.codex')
  const podpostHome = env.PODPOST_HOME && env.PODPOST_HOME.trim()
    ? env.PODPOST_HOME.trim()
    : join(home, '.podpost')

  const candidates = []
  if (env.PODPOST_MCP_PATH && env.PODPOST_MCP_PATH.trim()) {
    candidates.push(env.PODPOST_MCP_PATH.trim())
  }
  // Direct repo checkout layout: <repo>/plugins/codex/scripts/podpost-mcp.mjs -> <repo>/agent/mcp.js
  candidates.push(resolve(scriptDir, '..', '..', '..', 'agent', 'mcp.js'))
  // Local marketplace root configured in $CODEX_HOME/config.toml
  for (const root of marketplaceRootsFromCodexConfig(codexHome)) {
    candidates.push(join(root, 'agent', 'mcp.js'))
  }
  // Git marketplace checkout cached by Codex
  candidates.push(join(codexHome, '.tmp', 'marketplaces', 'podpost', 'agent', 'mcp.js'))
  // Standard user-level managed Podpost MCP runtime
  candidates.push(join(podpostHome, 'mcp', 'mcp.js'))

  for (const candidate of candidates) {
    if (isRegularFile(candidate)) return candidate
  }
  return null
}

function main() {
  const entry = resolveMcpEntry()
  if (!entry) {
    process.stderr.write(
      'Podpost MCP server not found. Set PODPOST_MCP_PATH to agent/mcp.js, ' +
      'install the Podpost local runtime (~/.podpost/mcp/mcp.js), or add the Podpost repository as a local Codex marketplace.\n'
    )
    process.exitCode = 1
    return
  }

  const env = {
    ...process.env,
    PODPOST_AGENT: process.env.PODPOST_AGENT || 'codex'
  }

  const child = spawn(process.execPath, [entry], {
    stdio: 'inherit',
    env,
    shell: false,
    windowsHide: true
  })

  const forward = (signal) => {
    try {
      child.kill(signal)
    } catch {
      // Child already exited.
    }
  }
  process.on('SIGINT', () => forward('SIGINT'))
  process.on('SIGTERM', () => forward('SIGTERM'))

  child.on('error', (error) => {
    process.stderr.write(`Podpost MCP launch error: ${error.message}\n`)
    process.exitCode = 1
  })
  child.on('exit', (code, signal) => {
    if (signal) {
      process.exitCode = 1
    } else {
      process.exitCode = code ?? 0
    }
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
