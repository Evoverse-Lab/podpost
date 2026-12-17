import { assert, test } from 'orca/testing'
import type { Bank, CardHandoffInput, KbMemory } from '../../protocol'
import { kbSearchEnter } from '../views/kb'
import { initialKbState } from './kb'
import { DeskState, type AssignTarget } from './core'
import { workerScope } from './agent-selection'

const a: Bank = { id: 'personal:alice', name: 'Alice 库' }, b: Bank = { id: 'team', name: '团队库' }
const memory = (bank: Bank, id: string): KbMemory => ({ bank: bank.id, id, title: id, snippet: '摘要', at: 1, tags: [] })
const list = (items: KbMemory[]) => ({ items, total: items.length, tags: [], hasMore: false })
function desk() {
  const calls: { name: string; input: unknown; resolve: (value: unknown) => void; reject: (error: Error) => void }[] = []
  const store = new DeskState({ on: () => ({ dispose() {} }), request(name, input) {
    return new Promise((resolve, reject) => calls.push({ name, input, resolve, reject }))
  } }, () => {})
  store.s.username = 'alice'
  return { store, calls, kb: store.kb }
}

test('native bank IDs are preserved and only explicit read-only banks are omitted from archive targets', async () => {
  const { store, calls, kb } = desk()
  const load = kb.kbLoadBanks()
  calls[0]?.resolve({ banks: [{ ...a, canWrite: false }, { id: 'podpost:docs', name: '项目文档' }] })
  await load
  assert.deepEqual(store.s.kbBanks.map(bank => bank.id), [a.id, 'podpost:docs'])
  assert.deepEqual(kb.writableBanks.map(bank => bank.id), ['podpost:docs'])
})

test('an excerpt with no document ID cannot be opened or handed off', async () => {
  const { store, calls, kb } = desk()
  await kb.kbOpenDoc({ ...memory(a, 'excerpt'), hasDocument: false })
  kb.kbAssign()
  assert.equal(store.s.kbDoc, null)
  assert.equal(store.s.assign, null)
  assert.deepEqual(calls, [])
})

test('switching bank and range starts new requests and stale success or failure cannot update the list', async () => {
  const { store, calls, kb } = desk()
  kb.kbOpenBank(a)
  kb.kbOpenBank(b)
  kb.kbSetRange('7')
  assert.equal(calls.length, 3)
  assert.equal((calls[2]?.input as { bank: string }).bank, b.id)
  calls[0]?.resolve(list([memory(a, 'private')]))
  calls[1]?.reject(Error('old failure'))
  await Promise.resolve()
  assert.equal(store.s.kbBrowseBusy, true)
  assert.equal(store.s.kbBrowseError, '')
  const current = memory(b, 'current')
  calls[2]?.resolve(list([current]))
  await Promise.resolve()
  assert.deepEqual(store.s.kbItems, [current])
  assert.equal(store.s.kbBrowseBusy, false)
})

test('new semantic searches replace in-flight ones and clearing discards late results', async () => {
  const { store, calls, kb } = desk()
  store.s.kbBank = a
  store.s.kbQuery = 'first'
  const first = kb.kbSearch()
  store.s.kbQuery = 'second'
  const second = kb.kbSearch()
  calls[0]?.resolve({ items: [memory(a, 'old')] })
  await first
  assert.equal(store.s.kbSearchBusy, true)
  kb.kbClearSearch()
  calls[1]?.reject(Error('late failure'))
  await second
  assert.equal(store.s.kbSearchBusy, false)
  assert.equal(store.s.kbResults, null)
  assert.equal(store.s.kbSearchError, '')
})

test('closing, switching document, and changing account reject old completions and clear private KB state', async () => {
  const { store, calls, kb } = desk()
  const old = kb.kbOpenDoc(memory(a, 'old'))
  const current = kb.kbOpenDoc(memory(b, 'current'))
  calls[0]?.resolve({ memory: { ...memory(a, 'old'), content: 'private' } })
  await old
  assert.equal(store.s.kbDoc?.id, 'current')
  kb.kbCloseDoc()
  calls[1]?.reject(Error('late detail failure'))
  await current
  assert.equal(store.s.kbDoc, null)
  assert.equal(store.s.kbDocError, '')
  Object.assign(store.s, { kbFilter: 'alice', kbBank: a, kbPeer: 'bob', kbPage: 2 })
  const banks = kb.kbLoadBanks(), doc = kb.kbOpenDoc(memory(a, 'private'))
  kb.invalidateBanks()
  calls[2]?.resolve({ banks: [a] })
  calls[3]?.resolve({ memory: { ...memory(a, 'private'), content: 'private' } })
  await Promise.all([banks, doc])
  for (const [key, value] of Object.entries(initialKbState())) {
    assert.deepEqual(store.s[key as keyof ReturnType<typeof initialKbState>], value, key)
  }
})

test('knowledge handoff waits for complete content and requires an explicit peer before auto-send', async () => {
  const { store, calls, kb } = desk()
  const sample = memory(a, 'doc')
  const reading = kb.kbOpenDoc(sample)
  kb.kbAssign()
  assert.equal(store.s.assign, null)
  calls[0]?.resolve({ memory: { ...sample, content: '全文 '.repeat(80) } })
  await reading
  kb.kbAssign()
  const form = store.s.assign!
  assert.equal(form.source?.kind, 'kb')
  const target = { kind: 'bot' as const, bot: 'Triage', host: { kind: 'local' as const } }
  store.orca.updateAssign({ target })
  assert.equal(store.orca.assignReady(store.s.assign!), true)
  store.s.messages = [{ id: 'unrelated', threadId: 'bob', type: 'card', from: 'bob', to: 'alice', at: 1, read: true,
    card: { title: 'other', content: 'private', tags: [] } }]
  store.orca.updateAssign({ autoSend: true })
  assert.equal(store.orca.assignReady(store.s.assign!), false)
  store.s.peers = ['bob']
  store.orca.updateAssign({ to: 'bob' })
  assert.equal(store.orca.assignCardId(store.s.assign!), undefined)
  const send = store.orca.submitAssign()
  const write = calls.find(call => call.name === 'orca.handoffBot')!
  assert.equal((write.input as { card: { content: string } }).card.content, '全文 '.repeat(80))
  assert.equal((write.input as CardHandoffInput).threadId, 'kb:["personal:alice","doc"]')
  assert.equal((write.input as CardHandoffInput).replyToPeer, 'bob')
  assert.equal(Object.hasOwn(write.input as object, 'cardId'), false)
  write.resolve({ id: 'oh', updatedAt: 1 })
  await send
})

test('Enter confirms search only after the IME candidate is committed', () => {
  const enter = { key: 'Enter', keyCode: 13, isComposing: false }
  assert.equal(kbSearchEnter(enter, true), false)
  assert.equal(kbSearchEnter({ ...enter, keyCode: 229 }, false), false)
  assert.equal(kbSearchEnter({ ...enter, isComposing: true }, false), false)
  assert.equal(kbSearchEnter(enter, false), true)
})

test('each KB handoff target receives the exact source and the full body in both delivery modes', async () => {
  const host = { kind: 'local' as const }
  const targets: [string, AssignTarget][] = [
    ['orca.handoffBot', { kind: 'bot', bot: 'Triage', host }],
    ['orca.handoffAgent', { kind: 'agent', id: 'codex-active', handle: 'term_kb', workspace: 'w', workspaceName: 'Project', agent: 'codex', host }],
    ['orca.startWorker', { kind: 'workspace', name: 'Project', selector: 'w', host }]
  ]
  const content = '长文开头\n' + '甲'.repeat(13000) + '\n最后一段保留'
  const kbSource = { bankId: a.id, bankName: a.name, docId: 'long-read', docTitle: 'long-read' }
  for (const [method, target] of targets) {
    for (const autoSend of [false, true]) {
      const writes: CardHandoffInput[] = []
      const store = new DeskState({ on: () => ({ dispose() {} }), async request(name, input) {
        if (name === 'orca.canHandoff') return { ok: true }
        if (name === 'orca.agents') return { agents: [{ id: 'codex', name: 'Codex', default: true }] }
        if (name === method) { writes.push(input as CardHandoffInput); return { id: 'oh', updatedAt: 1 } }
        return new Promise(() => {})
      } }, () => {})
      store.s.username = 'alice'
      store.s.peers = ['bob']
      store.s.kbBanks = [a]
      store.s.kbDoc = { ...memory(a, kbSource.docId), content }
      store.kb.kbAssign()
      store.orca.updateAssign({ target, autoSend, to: 'bob' })
      await store.s.assign!.agents.use(workerScope(target))
      await store.orca.submitAssign()
      assert.equal(writes.length, 1, method)
      const sent = writes[0]!
      assert.deepEqual(sent.kbSource, kbSource)
      assert.equal(sent.card.content, content)
      assert.equal(sent.threadId, 'kb:["personal:alice","long-read"]')
      assert.equal(sent.mode, autoSend ? 'process' : 'context')
      assert.equal(sent.autoSend, autoSend)
      assert.equal(Object.hasOwn(sent, 'cardId'), false)
      assert.equal(Object.hasOwn(sent, 'replyToPeer'), autoSend)
      assert.equal(sent.replyToPeer, autoSend ? 'bob' : undefined)
    }
  }
})
