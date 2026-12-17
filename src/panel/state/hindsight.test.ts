import { assert, test } from 'orca/testing'
import type { SessionState } from '../../protocol'
import { DeskState } from './core'

test('Hindsight testing is read-only and same-address key reuse never returns the key to the Panel', async () => {
  const saved = 'https://podpost.example.com/knowledge'
  let session: SessionState = {
    backend: 'lite', serverUrl: 'https://podpost.example.com', username: 'alice', hasToken: true, ws: 'connected', tokenStore: 'keyring',
    hindsight: { configured: true, connected: true, url: saved, hasApiKey: true, bankCount: 3 },
    capabilities: { dm: true, cards: true, attachments: true, rooms: true, botTriggers: true, hiddenConversations: true,
      selfCopy: true, selfCopySplit: false, knowledge: true, archives: true, inviteRegister: true }
  }
  const calls: { name: string; input: unknown }[] = []
  const store = new DeskState({
    async request(name, input) {
      if (name === 'session.get') return session
      if (name === 'chat.page') return { messages: [] }
      if (name === 'hindsight.test') {
        calls.push({ name, input })
        return { ok: false, error: '示例知识库暂不可用' }
      }
      if (name === 'hindsight.configure') {
        calls.push({ name, input })
        const config = input as { url: string; apiKey?: string; keepSavedApiKey?: boolean }
        session = { ...session, hindsight: { configured: true, connected: true, url: config.url.replace(/\/+$/, ''),
          hasApiKey: !!(config.apiKey || config.keepSavedApiKey), bankCount: 1 } }
        return session
      }
      return new Promise(() => {})
    },
    on: () => ({ dispose() {} })
  }, () => {})
  await store.session.load()
  const view = store.hindsight
  view.url = saved + '/'
  await view.run('test')
  assert.deepEqual(calls.at(-1), { name: 'hindsight.test', input: { url: saved + '/', useSavedApiKey: true } })
  assert.equal(view.result?.ok, false)
  assert.equal(store.s.hindsight.connected, true)
  assert.equal(store.s.hindsight.bankCount, 3)
  await view.run('configure')
  assert.deepEqual(calls.at(-1), { name: 'hindsight.configure', input: { url: saved + '/', keepSavedApiKey: true } })
  assert.equal(view.apiKey, '')
  assert.equal(store.s.hindsight.bankCount, 1)

  view.url = 'http://localhost:8888'
  await view.run('configure')
  assert.deepEqual(calls.at(-1), { name: 'hindsight.configure', input: { url: 'http://localhost:8888' } })
  assert.equal(store.s.hindsight.hasApiKey, false)
  assert.equal(store.session.canArchive, true)
})
