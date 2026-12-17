import { assert, test } from 'orca/testing'
import type { McpRemotePreview, McpState, McpTargetStatus } from '../../protocol'
import { clearRetryLabel, mcpEntryFailure } from '../views/mcp-settings'
import { DeskState } from './core'

const local: McpTargetStatus = {
  environmentId: 'local', name: '本机', isLocal: true, auto: true,
  bundledVersion: '0.4.0', installedVersion: '0.4.0', account: 'synced', state: 'ready',
  entries: [{ kind: 'agent', id: 'codex', label: 'Codex', state: 'managed' },
    { kind: 'bot', id: 'Index', label: 'Index', state: 'manual', canToggle: true },
    { kind: 'bot', id: 'Triage', label: 'Triage', state: 'inherited' }]
}
const remote: McpTargetStatus = {
  environmentId: 'remote-id', name: 'dev-linux-a', isLocal: false, auto: false, sshAlias: 'dev-linux-a',
  bundledVersion: '0.4.0', account: 'absent', state: 'needs_consent', entries: []
}
const snapshot: McpState = {
  localAuto: true, bundledVersion: '0.4.0', launcherPath: '~/.podpost/mcp/mcp.js', targets: [local, remote]
}

type Call = { name: string; input: unknown }

function desk(reply: (call: Call) => unknown = () => snapshot) {
  const calls: Call[] = []
  const events = new Map<string, (payload: never) => void>()
  const store = new DeskState({
    on(name, handler) { events.set(name, handler); return { dispose() {} } },
    async request(name, input) {
      if (!name.startsWith('mcp.')) return new Promise(() => {})
      const call = { name, input }
      calls.push(call)
      return reply(call)
    }
  }, () => {})
  return { store, calls, emit: (state: McpState) => events.get('mcp.changed')?.(state as never) }
}

function preview(input: { environmentId: string; sshAlias?: string; mode: 'once' | 'auto' }): McpRemotePreview {
  const sshAlias = input.sshAlias ?? 'dev-linux-a'
  return { environmentId: input.environmentId, sshAlias, mode: input.mode, consentId: 'grant:' + sshAlias + ':' + input.mode,
    name: 'dev-linux-a', remoteUser: 'runner', willSyncAccount: true, willRegisterAgents: ['codex'], manualAgents: ['agy'] }
}

test('the MCP event replaces the full snapshot and wins over an older probe', async () => {
  let respond!: (state: McpState) => void
  const { store, calls, emit } = desk(() => new Promise(resolve => { respond = resolve }))
  store.setup()
  const loading = store.mcp.load(true)
  const newer: McpState = { ...snapshot, targets: [local, { ...remote, state: 'offline', account: 'pending_clear' }] }
  emit(newer)
  respond(snapshot)
  await loading
  assert.deepEqual(calls, [{ name: 'mcp.status', input: { refresh: true } }])
  assert.equal(store.mcp.state, newer)
  assert.equal(store.mcp.summary, '远端待清理')
  emit(snapshot)
  assert.equal(store.mcp.summary, '本机已就绪 · 已接 1 个 Agent')
})

test('local actions use the frozen inputs and uninstall waits for modal confirmation', async () => {
  const { store, calls } = desk(({ name }) => name === 'mcp.localPreview'
    ? { consentId: 'reviewed', mode: 'once', runtimePath: '/runtime', accountPath: '/account', configPaths: ['/codex/config.toml'] }
    : { ...snapshot, localAuto: false, targets: [{ ...local, auto: false }, remote] })
  store.mcp.changed(snapshot)
  await store.mcp.setLocalAuto(false)
  assert.equal(store.mcp.state?.localAuto, false)
  await store.mcp.syncLocal()
  assert.ok(store.s.dialog?.body.includes('/codex/config.toml'))
  assert.ok(!calls.some(call => call.name === 'mcp.syncLocal'))
  await store.ui.confirmDialog()
  store.mcp.askUninstallLocal()
  assert.equal(store.s.dialog?.confirmLabel, '确认卸载')
  store.ui.closeDialog()
  assert.equal(calls.length, 3)
  store.mcp.askUninstallLocal()
  await store.ui.confirmDialog()
  assert.deepEqual(calls, [
    { name: 'mcp.setAutoInstall', input: { enabled: false } },
    { name: 'mcp.localPreview', input: { mode: 'once' } },
    { name: 'mcp.syncLocal', input: { consentId: 'reviewed' } },
    { name: 'mcp.uninstallLocal', input: undefined }
  ])
})

test('a changed alias requires a fresh preview and binds confirmation to the returned alias and mode', async () => {
  const { store, calls } = desk(({ name, input }) => name === 'mcp.remotePreview' ?
    preview(input as Parameters<typeof preview>[0]) : snapshot)
  store.mcp.changed(snapshot)
  const id = remote.environmentId
  await store.mcp.beginPreview(id, 'once')
  assert.equal(store.mcp.draft(id)?.preview?.remoteUser, 'runner')
  store.mcp.editAlias(id, '  dev-linux-a-ssh  ')
  await store.mcp.confirmPreview(id)
  assert.equal(calls.length, 1)
  await store.mcp.preview(id)
  await store.mcp.confirmPreview(id)
  await store.mcp.confirmPreview(id)
  await store.mcp.setRemoteAuto(id, true)
  await store.mcp.confirmPreview(id)
  await store.mcp.setRemoteAuto(id, false)
  assert.deepEqual(calls, [
    { name: 'mcp.remotePreview', input: { environmentId: id, sshAlias: 'dev-linux-a', mode: 'once' } },
    { name: 'mcp.remotePreview', input: { environmentId: id, sshAlias: 'dev-linux-a-ssh', mode: 'once' } },
    { name: 'mcp.syncRemote', input: { environmentId: id, sshAlias: 'dev-linux-a-ssh', consentId: 'grant:dev-linux-a-ssh:once' } },
    { name: 'mcp.remotePreview', input: { environmentId: id, sshAlias: 'dev-linux-a', mode: 'auto' } },
    { name: 'mcp.setRemoteAuto', input: { environmentId: id, sshAlias: 'dev-linux-a', consentId: 'grant:dev-linux-a:auto', enabled: true } },
    { name: 'mcp.setRemoteAuto', input: { environmentId: id, enabled: false } }
  ])
})

test('a binding change or account reset discards a pending authorization', async () => {
  let respond!: (result: McpRemotePreview) => void
  const { store, calls } = desk(() => new Promise(resolve => { respond = resolve }))
  const id = remote.environmentId
  store.mcp.changed(snapshot)
  const loading = store.mcp.beginPreview(id, 'once')
  store.mcp.changed({ ...snapshot, targets: [local, { ...remote, sshAlias: 'rebound' }] })
  respond(preview({ mode: 'once', environmentId: id }))
  await loading
  assert.equal(store.mcp.draft(id), undefined)
  await store.mcp.confirmPreview(id)
  const next = store.mcp.beginPreview(id, 'auto')
  store.mcp.resetAccount()
  respond(preview({ mode: 'auto', environmentId: id, sshAlias: 'rebound' }))
  await next
  await store.mcp.confirmPreview(id)
  assert.deepEqual(calls.map(call => call.name), ['mcp.remotePreview', 'mcp.remotePreview'])
})

test('auto-upgrade follows the saved status after confirmation and on panel reopen', async () => {
  const manual = { ...remote, state: 'ready' as const, account: 'synced' as const, installedVersion: '0.3.0' }
  let target = manual
  let saveAuto = false
  const reply = ({ name, input }: Call) => {
    if (name === 'mcp.remotePreview') return preview(input as Parameters<typeof preview>[0])
    if (name === 'mcp.setRemoteAuto' && saveAuto) target = { ...target, auto: (input as { enabled: boolean }).enabled }
    return { ...snapshot, targets: [local, target] }
  }
  const { store } = desk(reply), id = remote.environmentId
  await store.mcp.load()
  assert.equal(store.mcp.remotes[0]?.auto, false)
  await store.mcp.setRemoteAuto(id, true)
  assert.equal(store.mcp.remotes[0]?.auto, false)
  await store.mcp.confirmPreview(id)
  assert.equal(store.mcp.draft(id)?.error, '自动升级尚未开启，请重新授权')
  assert.equal(store.mcp.remotes[0]?.auto, false)

  saveAuto = true
  await store.mcp.setRemoteAuto(id, true)
  await store.mcp.confirmPreview(id)
  assert.equal(store.mcp.draft(id), undefined)
  assert.equal(store.mcp.targetError(id), undefined)
  assert.equal(store.mcp.remotes[0]?.auto, true)
  const reopened = desk(reply).store.mcp
  await reopened.load()
  assert.equal(reopened.remotes[0]?.auto, true)
  await reopened.setRemoteAuto(id, false)
  assert.equal(reopened.remotes[0]?.auto, false)
})

test('remote authorization stays visible during submission and requires a fresh preview after a sync failure', async () => {
  let finish!: (state: McpState) => void
  const id = remote.environmentId
  const manual = { ...remote, state: 'ready', account: 'synced', installedVersion: '0.3.0' } as const
  const initial = { ...snapshot, targets: [local, manual] }
  const { store, calls, emit } = desk(({ name, input }) => {
    if (name === 'mcp.remotePreview') return preview(input as Parameters<typeof preview>[0])
    if (name === 'mcp.setRemoteAuto') return new Promise<McpState>(resolve => { finish = resolve })
    return initial
  })
  store.setup()
  store.mcp.changed(initial)
  await store.mcp.setRemoteAuto(id, true)
  const submitting = store.mcp.confirmPreview(id)
  assert.equal(store.mcp.draft(id)?.submission, 'running')
  await store.mcp.confirmPreview(id)
  assert.equal(calls.filter(call => call.name === 'mcp.setRemoteAuto').length, 1)

  const saved = { ...manual, auto: true, remoteUser: 'runner' }
  emit({ ...initial, targets: [local, { ...saved, state: 'busy' }] })
  assert.equal(store.mcp.draft(id)?.submission, 'running')
  const failure: McpState = { ...initial, targets: [local, {
    ...saved, state: 'offline', error: { code: 'offline', message: '远端暂时不可用，待恢复后重试' }
  }] }
  finish(failure)
  await submitting
  assert.equal(store.mcp.draft(id)?.submission, 'failed')
  assert.equal(store.mcp.draft(id)?.error, '远端暂时不可用，待恢复后重试')
  assert.equal(store.mcp.draft(id)?.preview, undefined)
  await store.mcp.confirmPreview(id)
  assert.equal(calls.filter(call => call.name === 'mcp.setRemoteAuto').length, 1)
})

test('a write failure consumes its preview while offline cleanup and supported Bot toggles retain exact inputs', async () => {
  const { store, calls } = desk(({ name, input }) => {
    if (name === 'mcp.remotePreview') return preview(input as Parameters<typeof preview>[0])
    if (name === 'mcp.syncRemote') throw Error('授权已过期')
    return snapshot
  })
  const mcp = store.mcp, id = remote.environmentId
  mcp.changed(snapshot)
  await mcp.beginPreview(id, 'once')
  await mcp.confirmPreview(id)
  assert.equal(mcp.targetError(id), '授权已过期')
  assert.equal(mcp.draft(id)?.error, '授权已过期')
  assert.equal(mcp.draft(id)?.preview, undefined)
  mcp.changed({ ...snapshot, targets: [local, { ...remote, state: 'offline', account: 'pending_clear' }] })
  await mcp.beginPreview(id, 'once')
  await mcp.retryClear(id)
  await mcp.toggleBot(local, local.entries[2]!, true)
  await mcp.toggleBot(local, local.entries[1]!, true)
  assert.deepEqual(calls.slice(2), [
    { name: 'mcp.retryRemoteClear', input: { environmentId: id } },
    { name: 'mcp.toggleBot', input: { environmentId: 'local', botName: 'Index', enabled: true } }
  ])
})

test('retry labels preserve cleanup intent and registration errors give actionable guidance', () => {
  assert.equal(clearRetryLabel(), '重试清除账号')
  assert.equal(clearRetryLabel('account'), '重试清除账号')
  assert.equal(clearRetryLabel('remove'), '重试卸载')
  assert.match(mcpEntryFailure('dir_missing')!, /配置目录尚未创建.*先启动一次/)
  assert.match(mcpEntryFailure('config_corrupt')!, /原文件未更改/)
})
