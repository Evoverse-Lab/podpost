'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

test('combined inbox finds an assigned card on an older room page and merges real private cards before limiting', async t => {
  const { LiteBackend } = require('../lib/lite')
  const { startLite } = require('./support/lite-server')
  const { randomUUID } = require('node:crypto')
  const direct = await startLite()
  t.after(() => direct.close())
  const config = { url: direct.url, agent: 'codex', host: 'localhost', backend: 'lite' }
  const alice = new LiteBackend({ ...config, token: direct.users.alice })
  const bob = new LiteBackend({ ...config, token: direct.users.bob })
  const roomId = randomUUID()
  await alice.rooms.manage({ action: 'create', roomId, name: '历史', usernames: ['bob'] })
  const { messageId } = await alice.rooms.send({ roomId, card: { title: '旧卡', content: '请核对', kind: 'todo', tags: [] }, files: [] })
  for (let i = 0; i < 101; i++) await direct.ok('/api/rooms/' + roomId + '/messages', direct.users.alice, { id: randomUUID(), type: 'text', text: String(i) })
  const chatId = await direct.send('alice', 'bob', { title: '私聊', content: '新卡', kind: 'todo', tags: [] })
  const { cards } = await bob.rooms.inbox(2, {})
  assert.deepEqual(cards.map(c => c.id), [chatId, messageId])
  assert.ok(!('roomId' in cards[0]))
  assert.equal(cards[1].roomId, roomId)
  assert.deepEqual((await bob.rooms.inbox(1, {})).cards.map(c => c.id), [chatId])
})
