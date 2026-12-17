'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')

const card = { kind: 'todo', title: 'Review', content: 'Please review', tags: [] }
const bot = { botName: 'Review Bot', host: { kind: 'remote', environment: 'dev' }, agent: 'codex' }
const text = value => ({ id: randomUUID(), type: 'text', text: value })
const group = (usernames = ['bob'], extra = {}) => ({ roomId: randomUUID(), roomType: 'group', name: 'Work', usernames, ...extra })

module.exports = function roomCases(fixture) {
  test('API2 room membership, read watermarks, cursor scopes and independent card states', async t => {
    const f = await fixture(t, 'alice', 'bob', 'carl')
    const q = group()
    const path = '/rooms/' + q.roomId
    const { room } = await f.ok('/rooms', f.alice, q)
    assert.equal(room.lastSeq, 0)
    assert.deepEqual(room.members.map(m => m.id), ['user:alice', 'user:bob'])
    assert.deepEqual((await f.ok('/rooms', f.alice, q)).room, room)
    await f.error('id_conflict', 409, '/rooms', f.alice, { ...q, name: 'Different' })
    await f.error('not_found', 404, path, f.carl)
    const first = { type: 'card', card, id: randomUUID(), mentions: [{ kind: 'all' }], assignees: ['user:bob'] }
    const { message } = await f.ok(path + '/messages', f.alice, first)
    assert.equal(message.seq, 1)
    const sent = await Promise.all(['two', 'three'].map(v => f.ok(path + '/messages', f.alice, text(v))))
    assert.deepEqual(sent.map(r => r.message.seq).sort(), [2, 3])
    assert.deepEqual((await f.ok(path + '/messages', f.alice, first)).message, message)
    await f.error('id_conflict', 409, path + '/messages', f.alice, { ...first, assignees: 'all' })
    const summary = async () => (await f.ok(path, f.bob)).room
    assert.equal((await summary()).lastCardTitle, card.title)
    assert.equal((await summary()).unreadCount, 3)
    assert.equal((await summary()).openTodoCount, 1)
    assert.equal((await summary()).hasUnreadMention, true)
    const tail = await f.ok(path + '/messages?limit=2', f.bob)
    assert.deepEqual(tail.messages.map(m => m.seq), [2, 3])
    assert.equal(tail.hasMore, true)
    assert.deepEqual((await f.ok(path + '/messages?beforeSeq=2', f.bob)).messages, [message])
    assert.deepEqual((await f.ok(path + '/messages?afterSeq=1', f.bob)).messages, tail.messages)
    const status = path + '/cards/' + first.id + '/status'
    const lease = { action: 'claim', agent: 'cli', host: 'one' }
    await f.ok(status, f.bob, lease)
    await f.error('claim_conflict', 409, status, f.bob, { ...lease, host: 'two' })
    await f.ok(status, f.bob, { ...lease, action: 'release' })
    const work = await f.ok(status, f.bob, { action: 'status', state: 'done', note: 'reviewed' })
    assert.equal(work.message.cardState.close.status, 'open')
    assert.equal(work.message.cardState.myHandled, null)
    const handle = path + '/cards/' + first.id + '/handled'
    await f.ok(handle, f.bob, { handled: true })
    assert.equal((await summary()).openTodoCount, 0)
    assert.equal((await summary()).unreadCount, 2)
    assert.equal((await f.ok(path + '/messages/' + first.id, f.alice)).message.cardState.myHandled, null)
    await f.ok(handle, f.bob, { handled: false })
    await f.ok(status, f.bob, { action: 'close' })
    assert.equal((await summary()).hasPendingCard, false)
    await f.ok(status, f.alice, { action: 'reopen' })
    assert.equal((await summary()).hasPendingCard, true)
    await f.ok(path + '/read', f.bob, { upToSeq: 3 })
    assert.deepEqual(await f.ok(path + '/read', f.bob, { upToSeq: 1 }), { myReadSeq: 3 })
    await f.ok(path + '/members', f.bob, { usernames: ['carl'] })
    assert.equal((await f.ok(path, f.carl)).room.myReadSeq, 3)
    await f.ok('/rooms', f.alice, group(['bob']))
    const page = await f.ok('/rooms?limit=1', f.bob)
    assert.equal(page.rooms.length, 1)
    const next = '?limit=1&cursor=' + page.nextCursor
    assert.equal((await f.ok('/rooms' + next, f.bob)).nextCursor, null)
    await f.error('invalid_cursor', 400, '/rooms' + next, f.carl)
    await f.error('invalid_cursor', 400, '/rooms' + next + '&unreadOnly=true', f.bob)
    assert.deepEqual((await f.ok('/rooms?unreadOnly=true', f.bob)).rooms, [])
  })

  test('API2 atomic thread root, local device normalization and group attachment revocation', async t => {
    const f = await fixture(t, 'alice', 'bob', 'carl')
    const roomId = randomUUID(), messageId = randomUUID()
    const path = '/rooms/' + roomId
    const file = await f.upload(f.alice, Buffer.from('private thread file'), 'note.txt', { roomId, messageId })
    const filePath = '/attachments/' + file.id
    const checkDenied = async token => {
      for (const suffix of ['', '/info', '/parts/0']) {
        const response = await f.raw(filePath + suffix, token)
        assert.ok([403, 404].includes(response.status))
        await response.arrayBuffer()
      }
    }
    await checkDenied(f.alice)
    const local = { ...bot, host: { kind: 'local', deviceId: '', hostName: 'desktop' } }
    const placeholder = 'bot:alice:local::Review%20Bot'
    const mention = { kind: 'bot', id: placeholder, botName: bot.botName, owner: 'alice' }
    const rootCard = { id: messageId, card, attachments: [file.id], mentions: [mention], assignees: [placeholder] }
    const create = { roomId, roomType: 'thread', usernames: ['bob'], deviceId: 'device/a', bots: [local], rootCard }
    await f.error('invalid_params', 400, '/rooms', f.alice, { ...create, rootCard: { ...rootCard, assignees: ['user:missing'] } })
    await f.error('not_found', 404, path, f.alice)
    await checkDenied(f.alice)
    const { room } = await f.ok('/rooms', f.alice, create)
    assert.equal(room.rootCardId, messageId)
    assert.deepEqual((await f.ok('/rooms', f.alice, create)).room, room)
    const root = (await f.ok(path + '/messages', f.bob)).messages[0]
    const normalized = 'bot:alice:local:device%2Fa:Review%20Bot'
    assert.equal(root.mentions[0].id, normalized)
    assert.equal(root.seq, 1)
    assert.deepEqual(root.card.assignees, [normalized])
    assert.deepEqual(root.attachments, [file.id])
    assert.equal((await f.ok(filePath + '/info', f.bob)).size, 19)
    assert.equal(await (await f.raw(filePath + '/parts/0', f.bob)).text(), 'private thread file')
    assert.equal((await f.raw(filePath + '/parts/1', f.bob)).status, 404)
    await checkDenied(f.carl)
    await f.ok(path + '/members', f.bob, { usernames: ['carl'] })
    assert.equal(await (await f.raw(filePath, f.carl)).text(), 'private thread file')
    await f.error('forbidden', 403, path, f.bob, { convert: true }, 'PATCH')
    const fixed = (await f.ok(path, f.alice, { convert: true }, 'PATCH')).room
    assert.equal(fixed.roomType, 'group')
    assert.equal(fixed.rootCardId, undefined)
    await f.ok(path + '/members/user:carl', f.alice, undefined, 'DELETE')
    await checkDenied(f.carl)
    await f.ok(path + '/members/user:alice', f.alice, undefined, 'DELETE')
    await checkDenied(f.alice)
    const inherited = (await f.ok(path, f.bob)).room
    assert.equal(inherited.createdBy, 'bob')
    assert.deepEqual(inherited.members.map(m => m.id), ['user:bob'])
    assert.equal(inherited.lastSeq, 2)
    await f.ok(path, f.bob, undefined, 'DELETE')
    assert.ok((await f.ok(path, f.bob)).room.dissolvedAt)
    assert.equal((await f.ok(path + '/messages', f.bob)).messages.length, 3)
    await checkDenied(f.bob)
    await f.error('invalid_state', 409, path + '/messages', f.bob, text('closed'))
    const solo = group([])
    await f.ok('/rooms', f.alice, solo)
    await f.ok('/rooms/' + solo.roomId + '/members/user:alice', f.alice, undefined, 'DELETE')
    assert.ok(f.app.store.query('SELECT dissolved_at FROM rooms WHERE id=?').get(solo.roomId).dissolved_at)
  })

  test('API2 hidden LWW ties, read cursors, private replay, member epochs and expired cursors', async t => {
    const f = await fixture(t, 'alice', 'bob', 'carl')
    const q = group()
    const path = '/rooms/' + q.roomId, key = 'room:' + q.roomId
    await f.ok('/rooms', f.alice, q)
    const first = (await f.ok(path + '/messages', f.alice, text('first'))).message
    const hidden = '/preferences/hidden'
    const update = (action, at) => ({ entries: { [key]: { action, at, hidden: action === 'hide' } } })
    const a = await f.stream(f.bob), b = await f.stream(f.bob)
    await f.ok(hidden, f.bob, update('hide', first.at), 'PUT')
    for (const stream of [a, b]) {
      assert.equal((await stream.next()).kind, 'room_updated')
      assert.deepEqual((await stream.next()).data, update('hide', first.at))
      stream.close()
    }
    assert.equal((await f.ok(path, f.bob)).room.unreadCount, 0)
    const unchanged = f.app.store.highWater()
    await f.ok(hidden, f.bob, update('message', first.at), 'PUT')
    assert.equal(f.app.store.highWater(), unchanged)
    assert.deepEqual(await f.ok(hidden, f.bob, update('unhide', first.at), 'PUT'), update('unhide', first.at))
    assert.deepEqual(await f.ok(hidden, f.alice), { entries: {} })
    await f.ok(hidden, f.bob, update('hide', first.at + 1), 'PUT')
    await f.ok(path + '/messages', f.bob, text('self'))
    assert.equal((await f.ok(hidden, f.bob)).entries[key].hidden, true)
    const last = (await f.ok(path + '/messages', f.alice, text('latest'))).message
    assert.deepEqual(await f.ok(hidden, f.bob, update('hide', first.at), 'PUT'), update('message', last.at))
    await f.ok(path + '/members/user:bob', f.alice, undefined, 'DELETE')
    assert.deepEqual(await f.ok(hidden, f.bob), { entries: {} })
    await f.error('not_found', 404, hidden, f.bob, update('hide', last.at), 'PUT')
    const removed = await f.stream(f.bob, 0)
    assert.equal((await removed.next()).data.removed, true)
    removed.close()
    await f.ok(path + '/members', f.alice, { usernames: ['bob'] })
    const replay = await f.stream(f.bob, 0)
    assert.equal((await replay.next()).kind, 'room_updated')
    const fresh = (await f.ok(path + '/messages', f.alice, text('after rejoin'))).message
    assert.equal((await replay.next()).data.messageId, fresh.id)
    const reset = await f.stream(f.bob, f.app.store.highWater() + 20)
    assert.equal((await reset.next()).kind, 'stream_reset')
    const subsequent = (await f.ok(path + '/messages', f.alice, text('after reset'))).message
    assert.equal((await reset.next()).data.messageId, subsequent.id)
  })
}
