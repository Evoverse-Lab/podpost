import { assert, test } from 'orca/testing'
import { credentialNotice, type HindsightStatus, type SessionState } from '../../protocol'
import { DeskState } from './core'
import { unconfiguredHindsight } from './hindsight'

const serverUrl = 'https://podpost.example.com'
const status: HindsightStatus = { configured: true, connected: true, url: 'http://localhost:8888', hasApiKey: false }
const snapshot = (hasToken: boolean | null, hindsight = unconfiguredHindsight): SessionState => ({
  username: 'alice', hasToken, ws: 'disconnected', tokenStore: 'keyring', backend: 'lite', serverUrl, hindsight,
  capabilities: { dm: true, cards: true, attachments: true, rooms: true, botTriggers: true, hiddenConversations: true,
    knowledge: hindsight.configured, archives: hindsight.configured, selfCopy: true, selfCopySplit: false, inviteRegister: true }
})

test('a confirmed missing credential brings the returning user to settings', async () => {
  let session = snapshot(null)
  const store = new DeskState({
    request: async name => {
      if (name === 'session.get') return session
      if (name === 'chat.page') return { messages: [] }
      return new Promise(() => {})
    },
    on: () => ({ dispose() {} })
  }, () => {})
  await store.session.load()
  assert.equal(store.s.tab, 'chat')
  assert.match(credentialNotice(store.s.username, store.s.hasToken), /自动重连/)
  session = snapshot(false)
  await store.session.load()
  assert.equal(store.s.tab, 'settings')
  assert.equal(credentialNotice(store.s.username, store.s.hasToken), '登录凭据已失效，请重新填写')
  session = snapshot(true)
  await store.session.load()
  assert.equal(credentialNotice(store.s.username, store.s.hasToken), '')
})

test('Hindsight browsing and credential re-reading are independent of each other', async () => {
  const calls: string[] = []
  let finish!: (value: SessionState) => void
  const denied = { ...snapshot(null, status), tokenError: '需要钥匙串授权' }
  const bank = { id: 'team', name: '团队库' }
  const store = new DeskState({
    async request(name) {
      calls.push(name)
      if (name === 'session.get') return denied
      if (name === 'session.reloadToken') return new Promise<SessionState>(resolve => { finish = resolve })
      if (name === 'chat.page') return { messages: [] }
      if (name === 'kb.banks') return { banks: [bank] }
      return new Promise(() => {})
    },
    on: () => ({ dispose() {} })
  }, () => {})
  await store.session.load()
  store.s.tab = 'kb'
  assert.equal(store.s.tokenError, denied.tokenError)
  await store.kb.kbLoadBanks()
  assert.deepEqual(store.s.kbBanks, [bank])
  const recovery = store.session.reloadToken()
  await store.session.reloadToken()
  assert.equal(store.s.tokenBusy, true)
  assert.equal(calls.filter(name => name === 'session.reloadToken').length, 1)
  finish(snapshot(true, status))
  await recovery
  assert.equal(store.s.tokenBusy, false)
  assert.equal(store.s.tokenError, '')
  assert.deepEqual(store.s.kbBanks, [bank])
  assert.equal(calls.filter(name => name === 'kb.banks').length, 1)
})

test('a health event retries the visible knowledge view even if Podpost message paging fails', async () => {
  let session = snapshot(true, { ...status, connected: false })
  const handlers = new Map<string, (event: never) => void>()
  const bank = { id: 'team', name: '团队库' }
  const store = new DeskState({
    async request(name) {
      if (name === 'session.get') return session
      if (name === 'chat.page') throw Error('消息加载失败')
      if (name === 'kb.banks') {
        if (!session.hindsight.connected) throw Error('Hindsight 尚未就绪')
        return { banks: [bank] }
      }
      return new Promise(() => {})
    },
    on: (name, handler) => {
      handlers.set(name, handler)
      return { dispose() {} }
    }
  }, () => {})
  store.setup()
  await store.session.load()
  store.s.tab = 'kb'
  await store.kb.kbLoadBanks()
  assert.ok(store.s.kbBanksError)
  session = snapshot(true, status)
  handlers.get('session.changed')?.({ username: 'alice' } as never)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(store.s.hindsight.connected, true)
  assert.equal(store.s.kbBanksError, '')
  assert.deepEqual(store.s.kbBanks, [bank])
})

test('disconnecting Hindsight invalidates its in-flight bank request and keeps the account and drafts', async () => {
  const calls: string[] = []
  let finishKb!: (value: unknown) => void
  const store = new DeskState({
    async request(name) {
      calls.push(name)
      if (name === 'session.get') return snapshot(true, status)
      if (name === 'chat.page') return { messages: [] }
      if (name === 'kb.banks') return new Promise(resolve => { finishKb = resolve })
      if (name === 'hindsight.disconnect') return snapshot(true)
      return new Promise(() => {})
    },
    on: () => ({ dispose() {} })
  }, () => {})
  const boot = store.session.load()
  store.session.choose('kb')
  assert.equal(store.s.tab, 'chat')
  assert.equal(calls.includes('kb.banks'), false)
  await boot
  const bank = { id: 'old-bank', name: '旧服务的知识库' }
  store.s.tab = 'kb'
  store.chat.type('bob', '草稿')
  const old = store.kb.kbLoadBanks()
  await store.hindsight.run('disconnect')
  finishKb({ banks: [bank] })
  await old
  assert.equal(store.s.username, 'alice')
  assert.equal(store.s.tab, 'chat')
  assert.equal(store.s.hindsight.configured, false)
  assert.deepEqual(store.s.kbBanks, [])
  assert.equal(store.chat.text('bob'), '草稿')
  assert.equal(store.session.canArchive, false)
  store.session.choose('kb')
  store.s.kbBank = bank
  store.s.kbQuery = '文档'
  await store.kb.kbLoadBanks()
  await store.kb.kbPage()
  await store.kb.kbSearch()
  await store.kb.kbOpenDoc({ id: 'doc', bank: bank.id, title: '文档', snippet: '', at: 1, tags: [] })
  await store.rooms.archives.open({ roomId: 'room' })
  assert.equal(store.s.tab, 'chat')
  assert.deepEqual(calls.filter(name => name.startsWith('kb.') || name.endsWith('Archive')), ['kb.banks'])
})
