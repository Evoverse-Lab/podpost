import { assert, test } from 'orca/testing'
import { handoffUpdate, parseStatus } from './card-status'
import type { OrcaHandoff } from './protocol'

test('a public completion distinguishes returned, draft, unfinished and failure without exposing the report', () => {
  const handoff: OrcaHandoff = {
    id: 'oh_local', threadId: 'alice', cardTitle: 'private title',
    target: { kind: 'worker', workspace: '/private/path', workspaceName: 'robots', agent: 'claude', host: { kind: 'remote', environment: 'remote-a' } },
    ref: 'ctx_private', state: 'done', result: 'private result', autoSend: true, at: 1, updatedAt: 2
  }
  const publicTarget = { agent: 'claude', workspaceName: 'robots', host: 'remote-a' }
  assert.deepEqual(handoffUpdate(handoff, false), { ...publicTarget, state: 'done' })
  assert.deepEqual(handoffUpdate(handoff, true), { ...publicTarget, state: 'returned' })
  assert.deepEqual(handoffUpdate({ ...handoff, autoSend: false }, true), { ...publicTarget, state: 'done' })
  assert.deepEqual(handoffUpdate({ ...handoff, state: 'failed' }, true), { ...publicTarget, state: 'unfinished' })
  assert.deepEqual(handoffUpdate({ ...handoff, state: 'failed', result: undefined }, false), { ...publicTarget, state: 'failed' })
  assert.deepEqual(handoffUpdate({ ...handoff, mode: 'context' }, false), { ...publicTarget, state: 'context' })
})

test('the receive projection drops opaque handles, unknown fields and invalid states', () => {
  const event = { by: 'alice', cardId: 'card-1', at: 10, state: 'working' }
  assert.deepEqual(parseStatus({ ...event, agent: 'term_private', workspaceName: 'orca_session_id:private', host: '/private/host', result: 'private' }, 'alice'), event)
  assert.equal(parseStatus({ ...event, state: 'unexpected' }, 'alice'), null)
  assert.equal(parseStatus(event, 'bob'), null)
})

test('the published status stays the old contract: a failure reason never leaks to the peer', () => {
  const handoff: OrcaHandoff = {
    id: 'oh_local', threadId: 'alice', cardTitle: 'private title',
    target: { kind: 'worker', workspace: '/private/path', workspaceName: 'robots', agent: 'claude' },
    ref: 'ctx_private', state: 'failed', error: "API Error: safeguards flagged Details: '[cyber]'",
    failureKind: 'policy', autoSend: false, at: 1, updatedAt: 2
  }
  const update = handoffUpdate(handoff, false)
  assert.deepEqual(update, { agent: 'claude', workspaceName: 'robots', state: 'failed' })
  assert.ok(!('failureKind' in update) && !('error' in update))
  // An older stored handoff without failureKind still projects the same way.
  const { failureKind: _kind, ...legacy } = handoff
  assert.deepEqual(handoffUpdate(legacy, false), update)
})
