import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import { test } from 'node:test'
import { DeskState } from './core'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function snapshot(serverUrl: string) {
  return {
    username: 'alice', backend: 'lite' as const, serverUrl, hasToken: true, ws: 'connecting' as const, tokenStore: 'keyring' as const,
    hindsight: { configured: false, connected: false, url: null, hasApiKey: false },
    capabilities: { dm: true, cards: true, attachments: true, rooms: false, botTriggers: false, knowledge: false,
      archives: false, inviteRegister: true, selfCopySplit: false, selfCopy: true, hiddenConversations: true }
  }
}

function panel(request: (name: string) => Promise<unknown>) {
  return new DeskState({
    request: async name => name === 'chat.page' ? { messages: [] } : request(name),
    on: () => ({ dispose() {} })
  }, () => {})
}

test('directory renders while history is pending and repeated refreshes share both requests', async () => {
  const directory = deferred<{ peers: string[] }>()
  const history = deferred<{ added: number }>()
  const calls: string[] = []
  const store = panel(name => {
    if (name === 'peers.list') { calls.push(name); return directory.promise }
    if (name === 'chat.recall') { calls.push(name); return history.promise }
    return new Promise(() => {})
  })
  await store.session.load(snapshot('https://first.example.com'))
  const a = store.chat.refresh(), b = store.chat.refresh()
  assert.equal(a, b)
  assert.deepEqual(calls, ['peers.list', 'chat.recall'])
  directory.resolve({ peers: ['bob'] })
  await a
  assert.deepEqual(store.s.peers, ['bob'])
  assert.equal(store.s.peersBusy, false)
  history.reject(new Error('History request failed'))
  await flush()
  assert.equal(store.s.peersError, '')
  assert.equal(store.s.toast?.tone, 'error')
  assert.match(store.s.toast?.text ?? '', /History request failed/)
})

test('a failed first directory load gets one reconnect retry, and a successful empty directory stays loaded', async () => {
  const initial = deferred<{ peers: string[] }>()
  let directories = 0
  let histories = 0
  const store = panel(name => {
    if (name === 'peers.list') return ++directories === 1 ? initial.promise : Promise.resolve({ peers: [] })
    if (name === 'chat.recall') { histories++; return Promise.resolve({ added: 0 }) }
    return new Promise(() => {})
  })
  await store.session.load(snapshot('https://first.example.com'))
  store.session.onStatus('connected')
  initial.reject(new Error('Directory unavailable while connecting'))
  await flush()
  assert.equal(store.s.peersBusy, false)
  assert.equal(store.s.peersError, '')
  assert.deepEqual(store.s.peers, [])
  assert.equal(directories, 2)
  store.session.onStatus('disconnected')
  store.session.onStatus('connected')
  await flush()
  assert.equal(directories, 2)
  assert.equal(histories, 1)
})

test('an earlier instance cannot publish directory or history outcomes after switching away and back', async () => {
  const first = deferred<{ peers: string[] }>()
  const history = deferred<{ added: number }>()
  let directories = 0
  let histories = 0
  const store = panel(name => {
    if (name === 'peers.list') return ++directories === 1 ? first.promise : Promise.resolve({ peers: ['peer-' + directories] })
    if (name === 'chat.recall') return ++histories === 1 ? history.promise : Promise.resolve({ added: 0 })
    return new Promise(() => {})
  })
  const original = snapshot('https://first.example.com')
  await store.session.load(original)
  await store.session.load(snapshot('https://second.example.com'))
  await store.session.load(original)
  await flush()
  assert.deepEqual(store.s.peers, ['peer-3'])
  first.resolve({ peers: ['old-peer'] })
  history.reject(new Error('Previous instance failed'))
  await flush()
  assert.deepEqual(store.s.peers, ['peer-3'])
  assert.equal(store.s.peersBusy, false)
  assert.equal(store.s.toast, null)
})
