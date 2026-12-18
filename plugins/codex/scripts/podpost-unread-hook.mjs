#!/usr/bin/env node
// Lightweight SessionStart hook for Codex: checks unread Podpost inbox cards
// within a strict <= 1.5s budget and silently exits 0 on any missing config,
// timeout, or network error so Codex startup is never blocked.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REQUEST_TIMEOUT_MS = 1200
const HARD_EXIT_MS = 1450

function readJsonFile(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function loadHookCredentials(env = process.env, home = homedir()) {
  const podpostHome = env.PODPOST_HOME && env.PODPOST_HOME.trim()
    ? env.PODPOST_HOME.trim()
    : join(home, '.podpost')

  let url = typeof env.PODPOST_URL === 'string' ? env.PODPOST_URL.trim() : ''
  let token = typeof env.PODPOST_TOKEN === 'string' ? env.PODPOST_TOKEN.trim() : ''

  if (!url || !token) {
    const fileConfig = readJsonFile(join(podpostHome, 'config.json'))
    if (fileConfig) {
      if (!url && typeof fileConfig.url === 'string') url = fileConfig.url.trim()
      if (!token && typeof fileConfig.token === 'string') token = fileConfig.token.trim()
    }
  }

  if (!url || !token) {
    const pluginAccount = readJsonFile(join(podpostHome, 'plugin-account', 'account.json'))
    if (pluginAccount) {
      if (!url && typeof pluginAccount.url === 'string') url = pluginAccount.url.trim()
      if (!token && typeof pluginAccount.token === 'string') token = pluginAccount.token.trim()
    }
  }

  if (!url || !token) return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  } catch {
    return null
  }
  return { base: url.replace(/\/+$/, ''), token }
}

export async function checkUnreadCards(options = {}) {
  const creds = loadHookCredentials(options.env, options.home)
  if (!creds) return null

  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = Math.min(options.timeoutMs ?? REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MS)
  try {
    const response = await fetchImpl(`${creds.base}/api/messages?inbox=open&limit=5`, {
      method: 'GET',
      headers: { authorization: `Bearer ${creds.token}` },
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (!response.ok) return null
    const data = await response.json().catch(() => null)
    if (!data || typeof data !== 'object') return null
    const list = Array.isArray(data.cards)
      ? data.cards
      : Array.isArray(data.messages)
        ? data.messages.filter((item) => item && item.card && !item.handled)
        : []
    if (!list.length) return null
    const first = list[0]
    const title = String(first?.card?.title || first?.title || 'Untitled card').replace(/[\r\n]+/g, ' ').slice(0, 80)
    const id = String(first?.id || '')
    const suffix = list.length === 1 ? 'card' : 'cards'
    return `Podpost: ${list.length} unread inbox ${suffix} (latest: "${title}"${id ? `, id: ${id}` : ''}). Run podpost_inbox or open podpost_panel to review.`
  } catch {
    return null
  }
}

async function main() {
  const failsafe = setTimeout(() => process.exit(0), HARD_EXIT_MS)
  failsafe.unref()
  const reminder = await checkUnreadCards()
  if (reminder) {
    process.stdout.write(reminder + '\n')
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch(() => {
    // Always exit silently so Codex startup is never disrupted.
  })
}
