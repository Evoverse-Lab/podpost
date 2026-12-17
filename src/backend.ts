import { createHash } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import type { BackendCapabilities, BackendConfig } from './protocol'
import { codedError } from './util'

export function normalizeEndpoint(value: unknown): string {
  try {
    if (typeof value !== 'string') throw new Error()
    const url = new URL(value.trim())
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) throw new Error()
    return url.href.replace(/\/+$/, '')
  } catch {
    throw codedError('invalid_params', '请填写不含凭据的 HTTP(S) 服务器地址')
  }
}

export function readBackendConfig(value: unknown): BackendConfig | null {
  const saved = value as Partial<BackendConfig> | null
  try {
    return saved?.backend === 'lite' ? { backend: 'lite', serverUrl: normalizeEndpoint(saved.serverUrl) } : null
  } catch { return null }
}

export function backendCapabilities(hasKnowledge = false): BackendCapabilities {
  return {
    dm: true, cards: true, attachments: true, rooms: true, botTriggers: true,
    hiddenConversations: true, selfCopy: true, inviteRegister: true, selfCopySplit: false,
    knowledge: hasKnowledge, archives: hasKnowledge
  }
}

export class DeviceIdentity {
  private pending?: Promise<string>
  constructor(private readonly storage: Pick<OrcaWorkerApi['storage'], 'get' | 'set'>) {}

  get(): Promise<string> {
    this.pending ??= this.load().catch(error => { this.pending = undefined; throw error })
    return this.pending
  }

  private async load() {
    // Retain the stored ID used by earlier Podpost builds and registered local Bots.
    const key = 'relay-device-id'
    const existing = await this.storage.get(key)
    if (typeof existing === 'string' && existing.trim()) return existing.trim()
    const id = crypto.randomUUID()
    await this.storage.set(key, id)
    return id
  }
}

export function accountScope(config: BackendConfig, username: string): string {
  return createHash('sha256').update(JSON.stringify([config.backend, config.serverUrl, username])).digest('hex')
}

export function accountStorage(storage: OrcaWorkerApi['storage'], scope: string): OrcaWorkerApi['storage'] {
  if (!scope) return storage
  const prefix = 'account:' + scope + ':'
  // Orca executable and identity settings belong to the installation.
  const shared = new Set(['orca-bin', 'orca-identity', 'orca-identity-run', 'orca-identity-home'])
  const key = (name: string) => shared.has(name) ? name : prefix + name
  return {
    ...storage,
    get: name => storage.get(key(name)),
    set: (name, value) => storage.set(key(name), value),
    delete: name => storage.delete(key(name)),
    keys: async () => (await storage.keys()).filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length))
  }
}
