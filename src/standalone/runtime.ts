// Local standalone OrcaWorkerApi runtime: private `0600` JSON storage & secrets,
// bidirectional sync with `~/.podpost/plugin-account/account.json`, panel RPC router,
// and SSE event dispatcher.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { Disposable, JsonValue, OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { McpAccount } from '../mcp-account'
import { codedError } from '../util'
import { defaultPodpostHome } from './lock'

type PanelHandler = (input: unknown, context: PanelRequestContext) => unknown

function atomicWritePrivateJson(filePath: string, data: Record<string, unknown>): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stage = join(dir, `.${randomUUID()}.tmp`)
  const fd = openSync(stage, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8')
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(stage, filePath)
  } catch (error) {
    rmSync(stage, { force: true })
    throw error
  }
}

function readPrivateJson(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

class FileJsonStore {
  private data: Record<string, JsonValue>
  private writeTail: Promise<void> = Promise.resolve()

  constructor(private readonly filePath: string) {
    this.data = readPrivateJson(filePath) as Record<string, JsonValue>
  }

  private persist(): Promise<void> {
    const snapshot = { ...this.data }
    const task = this.writeTail.then(() => {
      atomicWritePrivateJson(this.filePath, snapshot)
    })
    this.writeTail = task.catch(() => {})
    return task
  }

  async get(key: string): Promise<JsonValue> {
    await this.writeTail
    return Object.prototype.hasOwnProperty.call(this.data, key) ? this.data[key]! : null
  }

  async set(key: string, value: JsonValue): Promise<void> {
    this.data[key] = value
    await this.persist()
  }

  async delete(key: string): Promise<void> {
    delete this.data[key]
    await this.persist()
  }

  async keys(): Promise<string[]> {
    await this.writeTail
    return Object.keys(this.data)
  }

  getSync(key: string): JsonValue {
    return Object.prototype.hasOwnProperty.call(this.data, key) ? this.data[key]! : null
  }

  setSync(key: string, value: JsonValue): void {
    this.data[key] = value
    atomicWritePrivateJson(this.filePath, this.data)
  }
}

export type StandaloneRuntimeOptions = {
  podpostHome?: string
  onEvent?: (name: string, payload: unknown) => void
  onLog?: (message: string) => void
}

export type StandaloneWorkerRuntime = {
  readonly api: OrcaWorkerApi
  readonly podpostHome: string
  dispatch(method: string, params?: unknown, signal?: AbortSignal): Promise<unknown>
  hasHandler(method: string): boolean
  hydrateFromPluginAccount(): void
  getUnread(): number
}

export function createStandaloneWorkerRuntime(options: StandaloneRuntimeOptions = {}): StandaloneWorkerRuntime {
  const podpostHome = options.podpostHome ?? defaultPodpostHome()
  const stateDir = join(podpostHome, 'standalone')
  const storage = new FileJsonStore(join(stateDir, 'storage.json'))
  const secrets = new FileJsonStore(join(stateDir, 'secrets.json'))
  const handlers = new Map<string, PanelHandler>()
  const eventListeners = new Map<string, Set<(payload: unknown) => void | Promise<void>>>()
  const storageListeners = new Set<(event: { key: string; value?: JsonValue }) => void>()
  let unreadCount = 0

  const log = (message: string) => {
    options.onLog?.(message)
  }

  /** Hydrates standalone storage/secrets from `~/.podpost/plugin-account/account.json`
   *  when the user has already signed in via Orca or CLI. */
  const hydrateFromPluginAccount = (): void => {
    try {
      const saved = new McpAccount(podpostHome).read()
      if (!saved || saved.backend !== 'lite' || !saved.owner || !saved.url || !saved.token) return
      const existingToken = secrets.getSync('podpost_token')
      const existingUser = storage.getSync('username')
      const existingBackend = storage.getSync('session.backend') as { serverUrl?: string } | null
      if (!existingToken || existingUser !== saved.owner || existingBackend?.serverUrl !== saved.url) {
        storage.setSync('username', saved.owner)
        storage.setSync('session.backend', { backend: 'lite', serverUrl: saved.url })
        secrets.setSync('podpost_token', saved.token)
      }
    } catch (error) {
      log(`standalone plugin-account hydrate skipped: ${String(error)}`)
    }
  }

  const noopDisposable: Disposable = { dispose() {} }

  const api = {
    api: 1,
    grantedCapabilities: ['storage:own', 'secrets:own', 'notifications:show'],
    log,
    commands: {
      register: () => noopDisposable
    },
    events: {
      on(event: string, handler: (payload: unknown) => void | Promise<void>): Disposable {
        let set = eventListeners.get(event)
        if (!set) {
          set = new Set()
          eventListeners.set(event, set)
        }
        set.add(handler)
        return { dispose: () => { set?.delete(handler) } }
      }
    },
    hooks: {
      on: () => noopDisposable
    },
    host: {
      async call(method: string, params?: unknown): Promise<unknown> {
        if (method === 'secrets.protection') return { status: 'available' }
        // Returning delivered: false delegates desktop alerts to NativeNotifier (osascript / notify-send).
        if (method === 'notifications.show') return { delivered: false }
        if (method === 'statusBar.update') {
          const text = (params as { text?: string } | undefined)?.text
          const parsed = Number(text)
          if (Number.isFinite(parsed)) unreadCount = parsed
          return { ok: true }
        }
        if (method === 'terminal.sendText') return { accepted: false }
        if (method === 'terminal.read') return { lines: [] }
        throw codedError('unknown_method', `Standalone runtime does not implement host method: ${method}`)
      }
    },
    panels: {
      handle(name: string, handler: PanelHandler): Disposable {
        handlers.set(name, handler)
        return {
          dispose() {
            if (handlers.get(name) === handler) handlers.delete(name)
          }
        }
      },
      post(event: string, payload?: unknown): void {
        options.onEvent?.(event, payload)
      }
    },
    storage: {
      get: (key: string) => storage.get(key),
      set: async (key: string, value: JsonValue) => {
        await storage.set(key, value)
        for (const listener of storageListeners) listener({ key, value })
      },
      delete: async (key: string) => {
        await storage.delete(key)
        for (const listener of storageListeners) listener({ key })
      },
      keys: () => storage.keys(),
      onDidChange(listener: (event: { key: string; value?: JsonValue }) => void): Disposable {
        storageListeners.add(listener)
        return { dispose: () => { storageListeners.delete(listener) } }
      }
    },
    settings: {
      get: async () => undefined,
      onDidChange: () => noopDisposable
    },
    secrets: {
      get: async (key: string) => {
        const value = await secrets.get(key)
        return typeof value === 'string' ? value : null
      },
      set: async (key: string, value: string) => {
        await secrets.set(key, value)
      },
      delete: async (key: string) => {
        await secrets.delete(key)
      }
    }
  } as unknown as OrcaWorkerApi

  const dispatch = async (method: string, params?: unknown, signal?: AbortSignal): Promise<unknown> => {
    const handler = handlers.get(method)
    if (!handler) throw codedError('unknown_method', `未知面板方法：${method}`)
    const context: PanelRequestContext = {
      panel: { id: 'standalone', surface: 'panel', contributionId: 'context-desk' },
      signal: signal ?? new AbortController().signal
    }
    return handler(params, context)
  }

  return {
    api,
    podpostHome,
    dispatch,
    hasHandler: (method: string) => handlers.has(method),
    hydrateFromPluginAccount,
    getUnread: () => unreadCount
  }
}
