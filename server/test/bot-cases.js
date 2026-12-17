'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')

async function setup(fixture, t, autoTrigger = true, local = false) {
  const f = await fixture(t, 'alice', 'bob', 'carl')
  const host = local ? { kind: 'local', deviceId: 'laptop', hostName: 'My laptop' } : { kind: 'remote', environment: 'dev' }
  const bot = { botName: 'review', host, agent: 'codex' }
  const roomId = randomUUID()
  const { room } = await f.ok('/rooms', f.alice, {
    roomId, roomType: 'group', name: 'Running', usernames: ['bob']
  })
  await f.ok('/preferences/bots', f.bob, { autoTrigger }, 'PUT')
  const { room: withBot } = await f.ok('/rooms/' + room.id + '/members', f.bob, { bot })
  const botId = withBot.members.find(m => m.kind === 'bot').id
  const path = '/rooms/' + roomId
  const mention = { id: botId, kind: 'bot', botName: bot.botName, owner: 'bob' }
  const pending = async token => (await f.ok('/triggers/pending?roomId=' + roomId, token ?? f.bob)).triggers
  const send = async (user = f.alice) => {
    const id = randomUUID()
    await f.ok(path + '/messages', user, { type: 'card', card: { title: 'review', content: 'please review', tags: [] },
      id, mentions: [mention, mention] })
    const trigger = (await pending()).find(tr => tr.messageId === id)
    return { trigger, url: '/triggers/' + trigger.id }
  }
  return { f, path, mention, send, pending, roomId }
}

module.exports = function botCases(fixture) {
  test('API2 Bot CAS, idempotent start, authenticated stable reply, finish and no recursive triggers', async t => {
    const { f, path, send, pending, mention } = await setup(fixture, t)
    const { trigger, url } = await send()
    assert.equal(trigger.status, 'pending')
    assert.deepEqual(await pending(f.alice), [])
    const devices = ['desktop', 'laptop'].map(deviceId => ({ deviceId, attemptId: randomUUID() }))
    await f.error('not_found', 404, url + '/claim', f.alice, devices[0])
    const attempts = await Promise.all(devices.map(q => f.ok(url + '/claim', f.bob, q)))
    assert.deepEqual(attempts.map(a => a.granted).sort(), [false, true])
    const index = attempts.findIndex(a => a.granted)
    const { replyId, leaseToken } = attempts[index]
    assert.match(replyId, /^[\da-f]{8}-[\da-f]{4}-5[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)
    assert.deepEqual(await f.ok(url + '/claim', f.bob, devices[index]), attempts[index])
    const credentials = { deviceId: devices[index].deviceId, leaseToken }
    await f.error('lease_lost', 409, url + '/renew', f.bob, { ...credentials, deviceId: devices[1-index].deviceId })
    assert.ok((await f.ok(url + '/renew', f.bob, credentials)).trigger.leaseUntil >= attempts[index].trigger.leaseUntil)
    const body = { type: 'text', text: 'reviewed', senderKind: 'bot', senderBotId: mention.id, id: replyId,
      triggerId: trigger.id, mentions: [mention], replyTo: trigger.messageId, ...credentials }
    await f.error('invalid_state', 409, path + '/messages', f.bob, body)
    assert.equal((await f.ok(url + '/start', f.bob, credentials)).started, true)
    assert.equal((await f.ok(url + '/start', f.bob, credentials)).started, false)
    const finish = { ...credentials, status: 'done', replyMessageId: replyId }
    await f.error('invalid_state', 409, url + '/finish', f.bob, finish)
    await f.error('invalid_state', 409, path + '/messages', f.bob, { ...body, id: randomUUID() })
    const { message } = await f.ok(path + '/messages', f.bob, body)
    assert.equal(message.triggerDepth, 1)
    assert.equal(message.seq, 2)
    assert.equal(message.leaseToken, undefined)
    const done = await f.ok(url + '/finish', f.bob, finish)
    assert.equal(done.trigger.status, 'done')
    assert.equal(done.trigger.leaseToken, undefined)
    assert.deepEqual(await f.ok(url + '/finish', f.bob, finish), done)
    assert.deepEqual((await f.ok(path + '/messages', f.bob, body)).message, message)
    assert.equal((await pending()).length, 1)
    await f.error('invalid_state', 409, url + '/finish', f.bob, { ...credentials, status: 'failed', error: 'later' })
  })

  test('API2 local Bot binding, approval, rejection, owner override, rolling rate and membership revocation', async t => {
    const { f, path, send, pending, mention } = await setup(fixture, t, false, true)
    const { url, trigger } = await send()
    assert.equal(trigger.status, 'pending_approval')
    assert.equal((await f.ok(path, f.bob)).room.hasUnreadMention, true)
    assert.equal((await f.ok(path + '/messages/' + trigger.messageId, f.bob)).message.pendingBotTriggers.length, 1)
    assert.equal((await f.ok(path + '/messages/' + trigger.messageId, f.alice)).message.pendingBotTriggers, undefined)
    await f.ok(url + '/reject', f.bob, {})
    assert.equal((await f.ok(url + '/reject', f.bob, {})).trigger.status, 'rejected')
    const other = await send()
    assert.equal((await f.ok(other.url + '/approve', f.bob, {})).trigger.status, 'pending')
    assert.equal((await f.ok(other.url + '/claim', f.bob, { deviceId: 'wrong', attemptId: '1' })).granted, false)
    const { leaseToken } = await f.ok(other.url + '/claim', f.bob, { deviceId: 'laptop', attemptId: '1' })
    assert.ok(leaseToken)
    for (let i = 0; i < 5; i++) assert.equal((await send(f.bob)).trigger.status, 'pending')
    assert.equal((await send(f.bob)).trigger.status, 'pending_approval')
    const count = (await pending()).length
    await f.ok(path + '/messages', f.alice, { type: 'text', id: randomUUID(), text: 'all', mentions: [{ kind: 'all' }] })
    assert.equal((await pending()).length, count)
    await f.error('forbidden', 403, path, f.alice, { botId: mention.id, autoTrigger: true }, 'PATCH')
    await f.ok(path, f.bob, { botId: mention.id, autoTrigger: true }, 'PATCH')
    await f.ok(path + '/members/user:bob', f.alice, undefined, 'DELETE')
    await f.error('not_found', 404, other.url + '/start', f.bob, { deviceId: 'laptop', leaseToken })
    assert.equal(f.app.store.query('SELECT status FROM room_bot_triggers WHERE id=?').get(other.trigger.id).status, 'failed')
    assert.equal((await f.ok(path, f.alice)).room.members.length, 1)
  })

  test('API2 Bot expiry recovers abandoned claims, settles one published reply and stalls long-running cards', async t => {
    const { f, path, send, pending, mention } = await setup(fixture, t)
    const changeTime = (id, assignment) => f.app.store.query('UPDATE room_bot_triggers SET ' + assignment + ' WHERE id=?').run(id)
    const { url, trigger } = await send()
    const attempt = { deviceId: 'one', attemptId: 'one' }
    const first = await f.ok(url + '/claim', f.bob, attempt)
    changeTime(trigger.id, 'lease_until=0')
    const second = await f.ok(url + '/claim', f.bob, { ...attempt, attemptId: 'two' })
    assert.equal(first.replyId, second.replyId)
    assert.notEqual(first.leaseToken, second.leaseToken)
    changeTime(trigger.id, 'lease_until=0, window_start=0')
    assert.equal((await pending())[0].status, 'expired')
    await f.ok(url + '/approve', f.bob, {})
    const { leaseToken } = await f.ok(url + '/claim', f.bob, attempt)
    await f.ok(url + '/start', f.bob, { deviceId: 'one', leaseToken })
    changeTime(trigger.id, 'lease_until=0')
    assert.equal((await pending())[0].status, 'running')
    changeTime(trigger.id, 'started_at=0')
    assert.equal((await pending())[0].status, 'failed')
    const msg = (await f.ok(path + '/messages/' + trigger.messageId, f.bob)).message
    assert.equal(msg.cardState.statuses[0].state, 'stalled')
    assert.equal(msg.cardState.statuses[0].participantId, mention.id)
    const other = await send()
    const claimed = await f.ok(other.url + '/claim', f.bob, attempt)
    const auth = { deviceId: 'one', leaseToken: claimed.leaseToken }
    await f.ok(other.url + '/start', f.bob, auth)
    await f.ok(path + '/messages', f.bob, { id: claimed.replyId, type: 'text', text: 'ok', senderKind: 'bot',
      replyTo: other.trigger.messageId, senderBotId: mention.id, triggerId: other.trigger.id, ...auth })
    changeTime(other.trigger.id, 'lease_until=0')
    assert.equal((await f.ok(other.url + '/finish', f.bob, { ...auth, status: 'done', replyMessageId: claimed.replyId })).trigger.status, 'done')
  })

  test('API2 presence events reflect visible device/Bot changes and expiration only', async t => {
    const { f, path } = await setup(fixture, t)
    const heartbeat = { deviceId: 'one', bots: [{ hostKey: 'remote:dev:review', name: 'review', agent: 'codex' }] }
    const events = () => f.app.store.query("SELECT count(*) n FROM events WHERE owner='alice' AND kind='room_presence'").get().n
    const baseline = events()
    await f.ok('/presence', f.bob, heartbeat)
    await f.ok('/presence', f.bob, heartbeat)
    assert.equal(events(), baseline + 1)
    await f.ok('/presence', f.bob, { ...heartbeat, deviceId: 'two' })
    assert.deepEqual(await f.ok(path + '/presence', f.alice), { online: { bob: { devices: 2, bots: ['remote:dev:review'] } } })
    await f.error('not_found', 404, path + '/presence', f.carl)
    f.app.store.query('UPDATE room_presence_devices SET expires_at=0 WHERE owner=?').run('bob')
    assert.deepEqual(await f.ok(path + '/presence', f.alice), { online: {} })
    assert.equal(events(), baseline + 3)
  })
}
