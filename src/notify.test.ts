import { assert, hostError, test } from 'orca/testing'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { appleScriptLiteral, plainText } from './native-notify'
import { NotifyService, type NotifyStore } from './notify'

type Call = { method: string; params: Record<string, unknown> }

function makeStore(initial: Record<string, JsonValue> = {}): NotifyStore & { data: Record<string, JsonValue> } {
  const data = { ...initial }
  return {
    data,
    get: async (key) => data[key] ?? null,
    set: async (key, value) => { data[key] = value }
  }
}

type Options = {
  /** notifications.show's answer, or a thrower. */
  answer?: () => unknown
  platform?: NodeJS.Platform
  now?: () => number
  spawnFails?: boolean
  store?: NotifyStore & { data: Record<string, JsonValue> }
}

function makeService(options: Options = {}) {
  const calls: Call[] = []
  const host = {
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params })
      if (method === 'notifications.show') return options.answer ? options.answer() : { delivered: true }
      return { ok: true }
    }
  } as unknown as OrcaWorkerApi['host']
  const spawns: { command: string; args: readonly string[] }[] = []
  const logs: string[] = []
  const store = options.store ?? makeStore()
  const service = new NotifyService({
    host,
    storage: store,
    unread: () => 2,
    log: (message) => logs.push(message),
    platform: options.platform ?? 'darwin',
    now: options.now ?? (() => 0),
    spawn: async (command, args) => {
      spawns.push({ command, args })
      if (options.spawnFails) throw new Error('command not found')
    }
  })
  return { service, calls, spawns, logs, store }
}

const shown = (calls: Call[]) => calls.filter((call) => call.method === 'notifications.show')
const badges = (calls: Call[]) => calls.filter((call) => call.method === 'statusBar.update')

test('delivered false falls back to the native command', async () => {
  const { service, calls, spawns } = makeService({ answer: () => ({ delivered: false }) })
  await service.notify('Podpost 测试通知', '来自 lin 的消息', 'alice')
  assert.equal(shown(calls).length, 1)
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].command, 'osascript')
  assert.deepEqual(spawns[0].args, [
    '-e',
    'display notification "来自 lin 的消息" with title "Podpost 测试通知" sound name "Ping"'
  ])
})

test('a throwing Orca call falls back to the native command too', async () => {
  const { service, calls, spawns, logs } = makeService({
    answer: () => { throw hostError('unavailable', 'no notification surface') }
  })
  await service.notify('标题', '正文', 'alice')
  assert.equal(spawns.length, 1)
  assert.ok(logs.some((line) => line.startsWith('notification failed:')))
})

test('when both transports fail the log carries one line, not one per message', async () => {
  const { service, spawns, logs } = makeService({ answer: () => ({ delivered: false }), spawnFails: true })
  await service.notify('一', 'a', 'alice')
  await service.notify('二', 'b', 'bob')
  assert.equal(spawns.length, 2)
  assert.equal(logs.filter((line) => line.startsWith('native notification failed:')).length, 1)
})

test('the native command follows the platform: osascript, notify-send, or none at all', async () => {
  const darwin = makeService({ platform: 'darwin', answer: () => ({ delivered: false }) })
  await darwin.service.notify('t', 'b', 'alice')
  assert.equal(darwin.spawns[0]?.command, 'osascript')

  const linux = makeService({ platform: 'linux', answer: () => ({ delivered: false }) })
  await linux.service.notify('Podpost 测试', '来自 lin 的消息', 'alice')
  assert.equal(linux.spawns[0]?.command, 'notify-send')
  assert.deepEqual(linux.spawns[0]?.args, ['-a', 'Podpost', '-u', 'normal', '--', 'Podpost 测试', '来自 lin 的消息'])

  const windows = makeService({ platform: 'win32', answer: () => ({ delivered: false }) })
  await windows.service.notify('t', 'b', 'alice')
  assert.equal(windows.spawns.length, 0)
  assert.deepEqual(windows.logs, [])
})

test('quotes, backslashes, line breaks and control characters are escaped, not shelled', async () => {
  const raw = '他说："你好"\n下一行 C:\\tmp\u0001'
  assert.equal(appleScriptLiteral(raw), '"他说：\\"你好\\"\\n下一行 C:\\\\tmp"')
  assert.equal(plainText(raw), '他说："你好"\n下一行 C:\\tmp')

  const { service, spawns } = makeService({ answer: () => ({ delivered: false }) })
  await service.notify(raw, raw, 'alice')
  const script = spawns[0].args[1]
  assert.equal(script, `display notification ${appleScriptLiteral(raw)} with title ${appleScriptLiteral(raw)} sound name "Ping"`)

  const linux = makeService({ platform: 'linux', answer: () => ({ delivered: false }) })
  await linux.service.notify(raw, raw, 'alice')
  assert.deepEqual(linux.spawns[0]?.args, ['-a', 'Podpost', '-u', 'normal', '--', plainText(raw), plainText(raw)])
})

test('one thread notifies at most once per five seconds; the rest only move the badge', async () => {
  let clock = 0
  const { service, calls } = makeService({ platform: 'win32', now: () => clock })
  await service.notify('一', 'a', 'alice')
  clock = 4_999
  await service.notify('二', 'b', 'alice')
  assert.equal(shown(calls).length, 1)
  assert.equal(badges(calls).length, 1)

  clock = 5_000
  await service.notify('三', 'c', 'alice')
  assert.equal(shown(calls).length, 2)

  // Another thread is unaffected by alice's window.
  await service.notify('四', 'd', 'bob')
  assert.equal(shown(calls).length, 3)
})

test('at most twenty notifications go out per minute, whatever the threads', async () => {
  let clock = 0
  const { service, calls } = makeService({ platform: 'win32', now: () => clock })
  for (let i = 0; i < 21; i++) await service.notify(`标题 ${i}`, '正文', `thread-${i}`)
  assert.equal(shown(calls).length, 20)
  assert.equal(badges(calls).length, 1)

  // After the window slides the budget frees up again.
  clock = 60_000
  await service.notify('再来一条', '正文', 'thread-21')
  assert.equal(shown(calls).length, 21)
})

test('the switch starts on, persists off and then notifies nothing at all', async () => {
  const store = makeStore()
  const { service, calls, spawns, store: _store } = makeService({ store })
  await service.init()
  assert.equal(service.enabled, true)

  await service.setEnabled(false)
  assert.equal(store.data['system-notifications'], false)

  await service.notify('不该弹', '正文', 'alice')
  assert.equal(shown(calls).length, 0)
  assert.equal(spawns.length, 0)
  assert.equal(badges(calls).length, 1, 'the unread badge still updates')
  assert.equal(badges(calls)[0]?.params.tooltip, 'Podpost unread notifications: 2')

  // A restart reads the stored switch instead of defaulting to on.
  const restarted = makeService({ store })
  await restarted.service.init()
  assert.equal(restarted.service.enabled, false)

  // Off does not consume the rate budget.
  await service.setEnabled(true)
  await service.notify('恢复后能弹', '正文', 'alice')
  assert.equal(shown(calls).length, 1)
})
