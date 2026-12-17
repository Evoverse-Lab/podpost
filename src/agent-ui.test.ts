// The agent rules the panel shows: who sent a message, which agent holds a card, and
// what the settings page tells an agent operator. No DOM here.
import { assert, test } from 'orca/testing'
import type { CardStatus, ChatMessage } from './protocol'
import {
  activityHost,
  activityText,
  agentEnvSample,
  agentSetup,
  agentTokenHint,
  agentUsageSample,
  cardActivity,
  claimActive,
  claimNotice,
  claimText,
  mergeClaim,
  originText,
  parseClaim,
  parseOrigin
} from './agent-ui'

const MINUTE = 60_000
const NOW = 1_765_300_000_000
const origin = { agent: 'claude', host: 'remote-a' }
const status = (patch: Partial<CardStatus>): CardStatus => ({
  cardId: 'c1', by: 'alice', state: 'working', at: NOW - MINUTE, ...patch
})

// --- origin -----------------------------------------------------------------

test('parseOrigin reads the agent, host and optional workspace', () => {
  assert.deepEqual(parseOrigin({ agent: 'claude', host: 'remote-a' }), { agent: 'claude', host: 'remote-a' })
  assert.deepEqual(
    parseOrigin({ agent: ' codex ', host: 'studio', workspace: 'ctx-desk' }),
    { agent: 'codex', host: 'studio', workspace: 'ctx-desk' }
  )
  // lite hands metadata back as stored strings.
  assert.deepEqual(parseOrigin('{"agent":"claude","host":"remote-a"}'), { agent: 'claude', host: 'remote-a' })
})

test('parseOrigin leaves anything incomplete empty instead of throwing', () => {
  for (const raw of [undefined, null, '', '{}', 'not json', 42, [], {}, { agent: 'claude' }, { host: 'x' }]) {
    assert.equal(parseOrigin(raw), null, JSON.stringify(raw))
  }
  assert.equal(parseOrigin({ agent: '   ', host: 'remote-a' }), null)
  assert.equal(parseOrigin({ agent: 'a\nb', host: 'remote-a' }), null)
  assert.equal(parseOrigin({ agent: 'x'.repeat(41), host: 'remote-a' }), null)
})

// --- claim ------------------------------------------------------------------

test('parseClaim needs an agent, a host and a positive expiry', () => {
  assert.deepEqual(parseClaim({ agent: 'claude', host: 'remote-a', expiresAt: NOW }), { agent: 'claude', host: 'remote-a', expiresAt: NOW })
  assert.deepEqual(parseClaim('{"agent":"claude","host":"remote-a","expiresAt":1}'), { agent: 'claude', host: 'remote-a', expiresAt: 1 })
  for (const raw of [null, undefined, {}, { agent: 'claude', host: 'remote-a' }, { agent: 'claude', host: 'remote-a', expiresAt: 0 }, { agent: 'claude', host: 'remote-a', expiresAt: 1.5 }, { agent: 'claude', host: 'remote-a', expiresAt: '1' }]) {
    assert.equal(parseClaim(raw), null, JSON.stringify(raw))
  }
})

test('a lease is live only before its expiry', () => {
  assert.ok(claimActive({ agent: 'claude', host: 'remote-a', expiresAt: NOW + 1 }, NOW))
  assert.notEqual(claimActive({ agent: 'claude', host: 'remote-a', expiresAt: NOW }, NOW), true)
  assert.notEqual(claimActive({ agent: 'claude', host: 'remote-a', expiresAt: NOW - 1 }, NOW), true)
  assert.notEqual(claimActive(null, NOW), true)
  assert.notEqual(claimActive(undefined, NOW), true)
})

test('mergeClaim keeps the newer lease and never shows an expired one', () => {
  const older = { agent: 'claude', host: 'remote-a', expiresAt: NOW + MINUTE }
  const newer = { agent: 'codex', host: 'studio', expiresAt: NOW + 5 * MINUTE }
  const expired = { agent: 'gemini', host: 'old', expiresAt: NOW - MINUTE }
  assert.deepEqual(mergeClaim(older, newer, NOW), newer)
  assert.deepEqual(mergeClaim(newer, older, NOW), newer)
  assert.deepEqual(mergeClaim(older, expired, NOW), older)
  assert.deepEqual(mergeClaim(undefined, newer, NOW), newer)
  assert.equal(mergeClaim(expired, undefined, NOW), null)
  assert.equal(mergeClaim(expired, expired, NOW), null)
})

// --- what a card shows ------------------------------------------------------

test('a live claim means the agent is working; a final status wins over it', () => {
  const claim = { agent: 'claude', host: 'remote-a', expiresAt: NOW + 5 * MINUTE }
  assert.deepEqual(cardActivity({ claim }, NOW), { agent: 'claude', host: 'remote-a', state: 'working', claimed: true })
  assert.deepEqual(
    cardActivity({ claim, status: status({ state: 'working', agent: 'codex', host: 'studio' }) }, NOW),
    { agent: 'claude', host: 'remote-a', state: 'working', claimed: true }
  )
  assert.deepEqual(
    cardActivity({ claim, status: status({ state: 'done', agent: 'claude', host: 'remote-a' }) }, NOW),
    { agent: 'claude', host: 'remote-a', state: 'done', claimed: false }
  )
})

test('an expired claim is not shown, and a lone status still reads', () => {
  const expired = { agent: 'claude', host: 'remote-a', expiresAt: NOW - MINUTE }
  assert.equal(cardActivity({ claim: expired }, NOW), null)
  assert.deepEqual(
    cardActivity({ claim: expired, status: status({ state: 'failed', agent: 'claude' }) }, NOW),
    { agent: 'claude', state: 'failed', claimed: false }
  )
  assert.equal(cardActivity({}, NOW), null)
  assert.equal(cardActivity({ claim: null, status: undefined }, NOW), null)
})

test('a status without an agent falls back to the person who sent it', () => {
  assert.deepEqual(cardActivity({ status: status({ state: 'handled' }) }, NOW), { agent: 'alice', state: 'handled', claimed: false })
})

test('the status bar reads agent first, with the machine only while working', () => {
  const line = (patch: Partial<CardStatus>, claim?: { agent: string; host: string; expiresAt: number }) => {
    const activity = cardActivity({ claim, status: Object.keys(patch).length ? status(patch) : undefined }, NOW)
    return activity ? activityText(activity) : ''
  }
  assert.equal(line({}, { agent: 'claude', host: 'remote-a', expiresAt: NOW + 5 * MINUTE }), 'claude 正在处理 · remote-a')
  assert.equal(line({ state: 'done', agent: 'claude', host: 'remote-a' }), 'claude 已完成')
  assert.equal(line({ state: 'failed', agent: 'claude', host: 'remote-a' }), 'claude 失败')
  assert.equal(line({ state: 'unfinished', agent: 'claude' }), 'claude 未完成')
  assert.equal(line({ state: 'returned', agent: 'claude' }), 'claude 已完成，结果已发回')
  assert.equal(line({ state: 'stalled', agent: 'claude', host: 'remote-a' }), 'claude 暂时没有进展 · remote-a')
  assert.equal(line({ state: 'context', agent: 'claude', workspaceName: 'ctx-desk' }), '已作为上下文交给 claude')
  assert.equal(line({ state: 'handled' }), 'alice 已处理')
  assert.equal(line({ state: 'received' }), 'alice 已收到')
})

test('the machine name is a chip only when the line does not carry it', () => {
  const working = cardActivity({ claim: { agent: 'claude', host: 'remote-a', expiresAt: NOW + 5 * MINUTE } }, NOW)
  const done = cardActivity({ status: status({ state: 'done', agent: 'claude', host: 'remote-a' }) }, NOW)
  assert.equal(working && activityHost(working), undefined)
  assert.equal(done && activityHost(done), 'remote-a')
  assert.equal(activityHost(null), undefined)
})

// --- labels -----------------------------------------------------------------

test('an origin tag names who sent it, the agent and where it ran', () => {
  assert.equal(originText(origin, '我'), '我 · claude · remote-a')
  assert.equal(originText(origin, 'alice'), 'alice · claude · remote-a')
  assert.equal(originText({ ...origin, workspace: 'ctx-desk' }, '我'), '我 · claude · ctx-desk · remote-a')
})

test('a claim reads as 处理中 on the card and as a warning in the confirm dialog', () => {
  const claim = { agent: 'claude', host: 'remote-a', expiresAt: NOW + 5 * MINUTE }
  assert.equal(claimText(claim, NOW), 'claude 处理中')
  assert.equal(claimText({ ...claim, expiresAt: NOW - 1 }, NOW), '')
  assert.equal(claimNotice(claim, NOW), '已被 claude 领取')
  assert.equal(claimNotice(null, NOW), '')
})

// --- settings: 给 agent 用 ---------------------------------------------------

const setup = { backend: 'lite' as const, url: 'https://podpost.example.com', agent: 'claude', host: 'remote-a' }

test('the agent setup sample is copyable env plus two commands, without a token', () => {
  assert.equal(
    agentEnvSample(setup),
    ['PODPOST_BACKEND=lite', 'PODPOST_URL=https://podpost.example.com', 'PODPOST_AGENT=claude', 'PODPOST_HOST=remote-a'].join('\n')
  )
  assert.equal(
    agentUsageSample(setup),
    'PODPOST_BACKEND=lite\nPODPOST_URL=https://podpost.example.com\nPODPOST_AGENT=claude\nPODPOST_HOST=remote-a\n\npodpost whoami\npodpost inbox'
  )
  assert.notEqual(agentUsageSample(setup).includes('TOKEN='), true)
  assert.equal(agentEnvSample({ ...setup, workspace: 'ctx-desk' }).split('\n').at(-1), 'PODPOST_WORKSPACE=ctx-desk')
})

test('the agent setup follows the environment, then the machine', () => {
  assert.deepEqual(agentSetup({ backend: 'lite', url: 'https://x', host: 'remote-a', env: {} }), {
    backend: 'lite', url: 'https://x', agent: 'claude', host: 'remote-a'
  })
  assert.equal(agentSetup({ backend: 'lite', url: '', host: 'local', env: { ORCA_AGENT: 'codex' } }).agent, 'codex')
  assert.equal(agentSetup({ backend: 'lite', url: '', host: 'local', env: { ORCA_AGENT: 'codex', PODPOST_AGENT: 'claude' } }).agent, 'claude')
  assert.equal(agentSetup({ backend: 'lite', url: '', host: 'local', env: { PODPOST_HOST: 'studio' } }).host, 'studio')
  assert.equal(agentSetup({ backend: 'lite', url: '', host: 'local', env: { PODPOST_WORKSPACE: 'ctx-desk' } }).workspace, 'ctx-desk')
  assert.equal(agentSetup({ backend: 'lite', url: '', host: 'local', env: { PODPOST_WORKSPACE: ' ' } }).workspace, undefined)
})

test('the token hint names its source and never the token', () => {
  assert.match(agentTokenHint('lite'), /登录/)
  assert.notEqual(agentTokenHint('lite').includes('PODPOST_TOKEN='), true)
})

test('the panel message type accepts both new fields as optional', () => {
  const plain: ChatMessage = {
    id: 'm5', threadId: 'alice', from: 'lin', to: 'alice', type: 'text', text: '好', at: NOW, read: true
  }
  assert.equal(plain.origin, undefined)
  const mine: ChatMessage = { ...plain, origin }
  assert.deepEqual(mine.origin, origin)
  const claimed: ChatMessage = { ...plain, claim: null }
  assert.equal(claimed.claim, null)
})
