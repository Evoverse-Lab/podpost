import type { SessionLoginInput, SessionState } from '../../protocol'
import { assert, test } from 'orca/testing'
import { DeskState } from './core'

function desk() {
  const calls: { name: string; input: unknown }[] = []
  let details = true
  const store = new DeskState({
    on: () => ({ dispose() {} }),
    async request(name, input) {
      calls.push({ name, input })
      switch (name) {
        case 'session.get': return {
          username: null, backend: 'lite', serverUrl: 'https://podpost.example.com', hasToken: false,
          ws: 'disconnected', tokenStore: 'keyring',
          capabilities: { dm: true, cards: true, attachments: true, rooms: true, botTriggers: true,
            hiddenConversations: true, knowledge: false, archives: false, selfCopy: true, selfCopySplit: false, inviteRegister: true },
          hindsight: { configured: false, connected: false, url: null, hasApiKey: false }
        } satisfies SessionState
        case 'session.logout': return { ok: true }
        case 'chat.page': return { messages: [] }
        case 'conversations.hidden': return { hidden: {} }
        case 'work.list': return { drafts: [], tasks: [] }
        case 'agent.info': return { backend: 'lite', agent: 'codex', url: 'https://podpost.example.com', host: 'host' }
        case 'orca.settings': return { workspaces: [], identity: null, cli: { found: true, source: 'path', bin: 'orca' } }
        case 'card.setStatusSettings': details = (input as {details: boolean}).details; return { ok: true }
        case 'card.statusSettings': return { details }
        case 'rooms.setBotSettings': return input
        case 'orca.saveSettings': return {}
      }
    }
  }, () => {})
  store.s.username = 'alice'
  store.s.hasToken = true
  store.s.tab = 'settings'
  return { store, calls }
}

test('the signed-in credentials stay collapsed until expanded and remain visible when logged out', () => {
  const { store } = desk(), { settings } = store
  assert.equal(settings.credentialsOpen, false)
  settings.editCredentials()
  assert.equal(settings.credentialsOpen, true)
  settings.editCredentials()
  assert.equal(settings.credentialsOpen, false)
  store.s.hasToken = false
  assert.equal(settings.credentialsOpen, true)
})

test('signing out requires explicit confirmation and cancelling keeps the credentials form', async () => {
  const { store, calls } = desk(), { settings } = store
  settings.editCredentials()
  await settings.logout()
  settings.confirmLogout(true)
  settings.confirmLogout(false)
  await settings.logout()
  assert.equal(calls.some(call => call.name === 'session.logout'), false)
  assert.equal(settings.credentialsOpen, true)
  settings.confirmLogout(true)
  await settings.logout()
  assert.equal(calls.filter(call => call.name === 'session.logout').length, 1)
  assert.equal(settings.confirmingLogout, false)
  assert.equal(store.s.hasToken, false)
})

test('both connection subpages return home and the Settings tab resets their navigation', async () => {
  const { store } = desk(), { settings } = store
  for (const page of ['agent', 'orca'] as const) {
    settings.open(page)
    assert.equal(settings.page, page)
    settings.open('home')
    assert.equal(settings.page, 'home')
    settings.open(page)
    store.session.choose('settings')
    assert.equal(settings.page, 'home')
  }
})

test('the three preference writes retain their original fields and refresh behavior', async () => {
  const { store, calls } = desk()
  await store.rooms.settings(false)
  await store.settings.statusDetails(false)
  await store.settings.setSystemNotifications(false)
  assert.deepEqual(calls, [
    { name: 'rooms.setBotSettings', input: { autoTrigger: false } },
    { name: 'card.setStatusSettings', input: { details: false } },
    { name: 'card.statusSettings', input: undefined },
    { name: 'orca.saveSettings', input: { notifications: false } }
  ])
  assert.equal(store.rooms.autoTrigger, false)
  assert.equal(store.settings.details, false)
  assert.equal(store.settings.systemNotifications, false)
})

test('setup tests the Podpost address, registers by invitation and logs in', async () => {
  const none = { dm: false, cards: false, attachments: false, rooms: false, botTriggers: false,
    hiddenConversations: false, knowledge: false, archives: false, selfCopy: false, selfCopySplit: false, inviteRegister: false }
  const base = { hasToken: false, ws: 'disconnected' as const, tokenStore: 'keyring' as const,
    hindsight: { configured: false, connected: false, url: null, hasApiKey: false } }
  const calls: { name: string; input: unknown }[] = []
  let snapshot: SessionState = { ...base, username: null, backend: null, capabilities: none }
  const service = new DeskState({
    async request(name, input) {
      calls.push({ name, input })
      if (name === 'session.get') return snapshot
      if (name === 'chat.page') return { messages: [] }
      if (name === 'session.test') return { ok: true }
      if (name === 'session.login' || name === 'session.register') {
        const endpoint = input as SessionLoginInput
        snapshot = { ...base, username: endpoint.username, hasToken: true, ws: 'connected',
          backend: 'lite', serverUrl: endpoint.url, capabilities: { ...none, dm: true, inviteRegister: true } }
        return { ok: true, username: endpoint.username }
      }
      return new Promise(() => {})
    },
    on: () => ({ dispose() {} })
  }, () => {})
  const { settings, s } = service
  await service.session.load()
  assert.equal(s.backend, null)
  assert.deepEqual(calls.map(call => call.name), ['session.get'])
  const url = 'https://podpost.example.com'
  Object.assign(settings.connection, { url: 'https://user:password@podpost.example.com', username: 'alice', secret: 'password' })
  await settings.testConnection()
  assert.equal(settings.connectionResult?.ok, false)
  assert.equal(calls.some(call => call.name === 'session.test'), false)
  settings.connection.url = url
  await settings.testConnection()
  assert.deepEqual(calls.at(-1), { name: 'session.test', input: { url } })
  settings.selectLoginMode('register')
  assert.equal(settings.connection.secret, '')
  assert.equal(settings.canSubmitConnection, false)
  Object.assign(settings.connection, { secret: 'password', inviteCode: ' team ' })
  await settings.saveSettings()
  assert.deepEqual(calls.find(call => call.name === 'session.register'), { name: 'session.register', input: {
    url, username: 'alice', password: 'password', inviteCode: 'team'
  } })
  assert.equal(s.backend, 'lite')
  assert.equal(settings.connection.secret, '')
  settings.connection.secret = 'password'
  await settings.saveSettings()
  assert.deepEqual(calls.find(call => call.name === 'session.login'), { name: 'session.login', input: {
    url, username: 'alice', password: 'password'
  } })
})
