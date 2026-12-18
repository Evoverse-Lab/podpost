#!/usr/bin/env node
'use strict'

const { join } = require('node:path')
const { homedir } = require('node:os')

const DEFAULT_TIMEOUT_MS = 1200
const HARD_EXIT_BUFFER_MS = 250

function resolvePodpostConfig(env = process.env, home = join(homedir(), '.podpost')) {
  try {
    const { loadConfig } = require('../agent/lib/config')
    const cfg = loadConfig(env, home)
    if (!cfg || cfg.backend !== 'lite' || !cfg.url || !cfg.token) return null
    return {
      url: String(cfg.url).replace(/\/+$/, ''),
      token: String(cfg.token)
    }
  } catch {
    return null
  }
}

async function fetchJson(fetchImpl, url, token, signal) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
    signal
  })
  if (!response || !response.ok) return null
  const text = await response.text()
  if (!text) return null
  return JSON.parse(text)
}

function countPendingCards(data) {
  if (!data || typeof data !== 'object') return { total: 0, todos: 0 }
  const list = Array.isArray(data.cards)
    ? data.cards
    : Array.isArray(data.messages)
      ? data.messages.filter(item => item && item.card && !item.handled)
      : []
  let todos = 0
  for (const item of list) {
    if (item?.card?.kind === 'todo') todos += 1
  }
  return { total: list.length, todos }
}

function countUnreadRooms(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.rooms)) return 0
  return data.rooms.filter(room => (room?.unreadCount ?? 0) > 0 || room?.unread === true).length || data.rooms.length
}

function formatReminder({ totalCards, todoCards, unreadRooms }) {
  const parts = []
  if (totalCards > 0) {
    const noun = totalCards === 1 ? 'card' : 'cards'
    const todoSuffix = todoCards > 0 ? ` (${todoCards} todo)` : ''
    parts.push(`${totalCards} unhandled ${noun}${todoSuffix}`)
  }
  if (unreadRooms > 0) {
    const roomNoun = unreadRooms === 1 ? 'room' : 'rooms'
    parts.push(`${unreadRooms} unread ${roomNoun}`)
  }
  if (!parts.length) return ''
  const command = totalCards > 0 ? '/podpost:inbox' : '/podpost:rooms'
  return `📬 Podpost: ${parts.join(' & ')} waiting — run ${command} or /podpost:panel`
}

async function checkPendingSummary(options = {}) {
  const env = options.env ?? process.env
  const home = options.home ?? join(homedir(), '.podpost')
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = Math.min(Math.max(Number(options.timeoutMs ?? DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS, 50), 1500)

  const config = options.config !== undefined ? options.config : resolvePodpostConfig(env, home)
  if (!config || !config.url || !config.token || typeof fetchImpl !== 'function') {
    return { totalCards: 0, todoCards: 0, unreadRooms: 0, line: '' }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()

  try {
    const [inboxResult, roomsResult] = await Promise.allSettled([
      fetchJson(fetchImpl, `${config.url}/api/messages?inbox=open&limit=20`, config.token, controller.signal),
      fetchJson(fetchImpl, `${config.url}/api/rooms?unreadOnly=true&limit=20`, config.token, controller.signal)
    ])
    const cards = inboxResult.status === 'fulfilled' ? countPendingCards(inboxResult.value) : { total: 0, todos: 0 }
    const unreadRooms = roomsResult.status === 'fulfilled' ? countUnreadRooms(roomsResult.value) : 0
    const summary = {
      totalCards: cards.total,
      todoCards: cards.todos,
      unreadRooms
    }
    return { ...summary, line: formatReminder(summary) }
  } catch {
    return { totalCards: 0, todoCards: 0, unreadRooms: 0, line: '' }
  } finally {
    clearTimeout(timer)
  }
}

async function runSessionStartHook(options = {}) {
  const result = await checkPendingSummary(options)
  if (result.line) {
    const out = options.stdout ?? process.stdout
    out.write(result.line + '\n')
  }
  return result
}

if (require.main === module) {
  const hardGuard = setTimeout(() => process.exit(0), DEFAULT_TIMEOUT_MS + HARD_EXIT_BUFFER_MS)
  if (typeof hardGuard.unref === 'function') hardGuard.unref()
  runSessionStartHook()
    .catch(() => {})
    .finally(() => {
      clearTimeout(hardGuard)
      process.exit(0)
    })
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  resolvePodpostConfig,
  countPendingCards,
  countUnreadRooms,
  formatReminder,
  checkPendingSummary,
  runSessionStartHook
}
