'use strict'

const { Rooms } = require('./rooms')
const { valid, found, allowed, fields } = require('./room-model')
const { json } = require('./http')

// All handlers run synchronously in the transaction, after the request body has been read.
const routes = [
  ['GET', 'preferences/hidden', rooms => rooms.store.preferences.snapshot(rooms.owner)],
  ['PUT', 'preferences/hidden', (rooms, [], requestData) => rooms.store.preferences.put(rooms.owner, requestData)],
  ['GET', 'preferences/bots', rooms => rooms.bots.settings()],
  ['PUT', 'preferences/bots', (rooms, [], requestData) => rooms.bots.settings(requestData)],
  ['POST', 'presence', (rooms, [], requestData) => rooms.bots.heartbeat(requestData)],
  ['GET', 'triggers/pending', (rooms, [], requestData) => rooms.bots.list(requestData)],
  [
    'POST',
    'triggers/:id/:action',
    (rooms, [id, action], requestData) => rooms.bots.action(id, action, requestData)
  ],
  ['GET', 'rooms', (rooms, [], requestData) => rooms.list(requestData)],
  ['POST', 'rooms', (rooms, [], requestData) => rooms.create(requestData)],
  ['GET', 'rooms/:id', (rooms, [id]) => rooms.get(id)],
  ['PATCH', 'rooms/:id', (rooms, [id], requestData) => rooms.patch(id, requestData)],
  [
    'DELETE',
    'rooms/:id',
    (rooms, [id]) => {
      allowed(rooms.room(id, true).created_by === rooms.owner)
      return rooms.dissolve(id)
    }
  ],
  ['POST', 'rooms/:id/members', (rooms, [id], requestData) => rooms.invite(id, requestData)],
  ['DELETE', 'rooms/:id/members/:member', (rooms, [id, member]) => rooms.remove(id, member)],
  ['GET', 'rooms/:id/messages', (rooms, [id], requestData) => rooms.messages.list(id, requestData)],
  [
    'GET',
    'rooms/:id/messages/:mid',
    (rooms, [id, messageId]) => {
      rooms.room(id)
      return { message: rooms.messages.view(rooms.messages.row(id, messageId)) }
    }
  ],
  ['POST', 'rooms/:id/messages', (rooms, [id], requestData) => rooms.messages.send(id, requestData)],
  ['POST', 'rooms/:id/read', (rooms, [id], requestData) => rooms.read(id, requestData)],
  [
    'POST',
    'rooms/:id/cards/:mid/handled',
    (rooms, [id, messageId], requestData) => rooms.messages.card(id, messageId, 'handled', requestData)
  ],
  [
    'POST',
    'rooms/:id/cards/:mid/status',
    (rooms, [id, messageId], requestData) => {
      valid(requestData.action !== 'handled')
      return rooms.messages.card(id, messageId, requestData.action, requestData)
    }
  ],
  [
    'GET',
    'rooms/:id/presence',
    (rooms, [id]) => {
      rooms.room(id, true)
      return rooms.bots.presence(id)
    }
  ]
].map(([method, path, run]) => ({
  method,
  path,
  pattern: new RegExp('^/api/' + path.replace(/:\w+/g, '([^/]+)') + '$'),
  run
}))
async function roomRequest(app, owner, req, pathname, params) {
  const route = routes.find(e => e.method === req.method && e.pattern.test(pathname))
  found(route)
  const args = pathname
    .match(route.pattern)
    .slice(1)
    .map(v => {
      try {
        return decodeURIComponent(v)
      } catch {
        valid(false)
      }
    })
  let requestData = Object.fromEntries(params)
  valid(Object.keys(requestData).length === params.size)
  if (!['rooms', 'rooms/:id/messages', 'triggers/pending'].includes(route.path) || req.method !== 'GET')
    fields(requestData)
  if (['POST', 'PUT', 'PATCH'].includes(req.method)) requestData = await json(req)
  else valid(!req.headers['transfer-encoding'] && !Number(req.headers['content-length']))
  if (route.method === 'POST' && route.path === 'rooms/:id/messages') {
    app.versionPolicy?.enforceSendMinimum(req)
    const existing = typeof requestData?.id === 'string'
      ? app.store.query('SELECT 1 FROM room_messages WHERE id=?').get(requestData.id)
      : null
    if (!existing) app.rateLimiter?.consume(owner)
  }
  const rooms = new Rooms(app.store, app.attachments, owner)
  // Expiry commits even if the subsequent operation rejects an expired credential.
  app.store.write(() => {
    rooms.bots.expirePresence()
    rooms.bots.settle()
  })
  return app.store.write(() => route.run(rooms, args, requestData))
}
module.exports = { roomRequest }
