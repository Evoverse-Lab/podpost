import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Bank, HindsightStatus } from './protocol'
import { normalizeEndpoint } from './backend'
import { codedError } from './util'

export type HindsightDocument = {
  id: string
  content?: string
  original_text?: string
  document_metadata?: unknown
  tags?: unknown
  created_at?: unknown
  updated_at?: unknown
  memory_unit_count?: unknown
}

export type HindsightRecall = {
  id?: string
  document_id?: string | null
  text?: string
  content?: string
  document_metadata?: unknown
  tags?: unknown
  created_at?: unknown
  updated_at?: unknown
}

export type RetainItem = {
  content: string
  document_id: string
  context: string
  metadata: Record<string, string>
  tags: string[]
}

const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const invalid = () => codedError('hindsight_response', 'Hindsight 返回了无法识别的响应')
const detail = (error: unknown) => /^(?:hindsight_[a-z]+|invalid_params|not_found|conflict)$/.test((error as {code?: string} | null)?.code ?? '') && error instanceof Error
  ? error.message : '无法完成 Hindsight 操作'

export class HindsightClient {
  readonly url: string
  constructor(url: string, private readonly apiKey?: string, private readonly lifetime?: AbortSignal,
    private readonly requestTimeout = 10_000) {
    this.url = normalizeEndpoint(url)
  }

  private async request(path: string, body?: unknown, timeout = this.requestTimeout) {
    const deadline = AbortSignal.timeout(timeout)
    const signal = this.lifetime ? AbortSignal.any([deadline, this.lifetime]) : deadline
    let response: Response
    try {
      response = await fetch(this.url + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { accept: 'application/json', ...(this.apiKey && { authorization: 'Bearer ' + this.apiKey }),
          ...(body !== undefined && { 'content-type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal, redirect: 'error'
      })
    } catch {
      if (this.lifetime?.aborted) throw codedError('conflict', 'Hindsight 配置已变更')
      throw codedError('hindsight_unavailable', deadline.aborted ? '连接 Hindsight 超时' : '无法连接 Hindsight，请检查服务地址')
    }
    if (response.ok) return response
    await response.body?.cancel().catch(() => {})
    if (response.status === 401 || response.status === 403) {
      throw codedError('hindsight_auth', 'Hindsight 拒绝访问，请检查 API Key 和访问权限')
    }
    if (response.status === 404) throw codedError('not_found', 'Hindsight 资源不存在')
    if (response.status >= 500 || response.status === 429) throw codedError('hindsight_unavailable', 'Hindsight 暂不可用，请稍后重试')
    throw codedError('hindsight_request', 'Hindsight 拒绝了请求（HTTP ' + response.status + '）')
  }

  private async json(path: string, body?: unknown, timeout?: number): Promise<unknown> {
    const response = await this.request(path, body, timeout)
    try { return await response.json() }
    catch (error) {
      if (this.lifetime?.aborted) throw codedError('conflict', 'Hindsight 配置已变更')
      if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) throw codedError('hindsight_unavailable', '读取 Hindsight 响应超时')
      throw invalid()
    }
  }

  async health(): Promise<void> {
    const response = await this.request('/health')
    await response.body?.cancel().catch(() => {})
  }

  async banks(): Promise<Bank[]> {
    const raw = await this.json('/v1/default/banks')
    const row = object(raw)
    const items = Array.isArray(raw) ? raw : [row?.banks, row?.items].find(Array.isArray)
    if (!items) throw invalid()
    const banks = new Map<string, Bank>()
    for (const item of items) {
      const bank = object(item)
      if (!bank) continue
      const id = text(bank.bank_id) || text(bank.id)
      if (!id || banks.has(id)) continue
      const description = text(bank.description)
      const total = [bank.count, bank.document_count, bank.memory_count].find(count)
      const canWrite = [bank.can_write, bank.canWrite].find(value => typeof value === 'boolean')
      banks.set(id, { id, name: text(bank.name) || id, ...(description && { description }),
        ...(total !== undefined && { count: total }), ...(typeof canWrite === 'boolean' && { canWrite }) })
    }
    if (items.length && !banks.size) throw invalid()
    return [...banks.values()]
  }

  private bank(id: string) {
    if (id === '.' || id === '..') throw codedError('invalid_params', '无效的 Hindsight 库 ID')
    return '/v1/default/banks/' + encodeURIComponent(id)
  }

  async documents(bank: string, limit: number, offset: number) {
    const row = object(await this.json(this.bank(bank) + '/documents?' + new URLSearchParams({
      limit: String(limit), offset: String(offset)
    })))
    if (!row || !Array.isArray(row.items) || !count(row.total) || !count(row.limit) || row.limit < 1 || row.offset !== offset) throw invalid()
    return { items: row.items as HindsightDocument[], total: row.total, limit: row.limit, offset }
  }

  async document(bank: string, id: string): Promise<HindsightDocument | null> {
    if (id === '.' || id === '..') throw codedError('invalid_params', '无效的 Hindsight 文档 ID')
    try {
      const row = object(await this.json(this.bank(bank) + '/documents/' + encodeURIComponent(id)))
      if (!row) throw invalid()
      return { ...row, id: text(row.id) || text(row.document_id) || id } as HindsightDocument
    } catch (error) {
      if ((error as {code?: string}).code === 'not_found') return null
      throw error
    }
  }

  async recall(bank: string, input: { query: string; budget?: string; max_tokens?: number }): Promise<HindsightRecall[]> {
    const row = object(await this.json(this.bank(bank) + '/memories/recall', input))
    const items = [row?.results, row?.memories].find(Array.isArray)
    if (!items) throw invalid()
    return items.filter(object) as HindsightRecall[]
  }

  async retain(bank: string, item: RetainItem): Promise<void> {
    const row = object(await this.json(this.bank(bank) + '/memories', { items: [item], async: false }, 90_000))
    if (!row || row.success === false || row.async === true) throw invalid()
  }
}

const CONFIG = 'hindsight.config'
const KEY_INDEX = 'hindsight.secret-index'
const keyPattern = /^hindsight\.api-key\.[a-f\d-]{36}$/
type Config = { url: string; secret?: string }
type SettingsInput = { url: string; apiKey?: string }

function inactive(): HindsightStatus {
  return { configured: false, connected: false, url: null, hasApiKey: false }
}

export class HindsightService {
  readonly ready: Promise<void>
  private queue: Promise<unknown> = Promise.resolve()
  private config: Config | null = null
  private client?: HindsightClient
  private connection = new AbortController()
  private snapshot = inactive()

  constructor(private readonly host: Pick<OrcaWorkerApi, 'storage' | 'secrets'>, private readonly changed: () => void) {
    this.ready = this.restore().catch(() => {})
  }

  status(): HindsightStatus { return { ...this.snapshot } }

  private post(status: HindsightStatus) {
    if (JSON.stringify(this.snapshot) === JSON.stringify(status)) return
    this.snapshot = status
    this.changed()
  }

  private reset(config: Config | null) {
    this.connection.abort()
    this.connection = new AbortController()
    this.client = undefined
    this.config = config
    this.post(config ? { configured: true, connected: false, url: config.url, hasApiKey: !!config.secret } : inactive())
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(() => this.ready).then(work)
    this.queue = next.catch(() => {})
    return next
  }

  private async getKey(config: Config) {
    if (!config.secret) return undefined
    let token: string | null
    try { token = await this.host.secrets.get(config.secret) }
    catch { throw codedError('hindsight_secret', '无法读取已保存的 Hindsight API Key，请检查密钥授权') }
    if (!token) throw codedError('hindsight_secret', 'Hindsight API Key 已丢失，请重新配置')
    return token
  }

  private async keys(): Promise<string[]> {
    const index = await this.host.storage.get(KEY_INDEX)
    const saved = Array.isArray(index) ? index.filter((item): item is string => typeof item === 'string' && keyPattern.test(item)) : []
    return [...new Set([...saved, ...(this.config?.secret ? [this.config.secret] : [])])]
  }

  private async prune(keys: string[], keep?: string) {
    const pending = new Set(keep ? [keep] : [])
    for (const name of keys) if (name !== keep) {
      try { await this.host.secrets.delete(name) } catch { pending.add(name) }
    }
    if (pending.size) await this.host.storage.set(KEY_INDEX, [...pending])
    else await this.host.storage.delete(KEY_INDEX)
    if (pending.size > (keep ? 1 : 0)) throw codedError('hindsight_secret', '无法删除 Hindsight API Key，请恢复密钥授权后重试')
  }

  private async restore() {
    const saved = object(await this.host.storage.get(CONFIG))
    const url = saved?.url
    const secret = saved?.secret
    if (typeof url !== 'string' || (secret !== undefined && (typeof secret !== 'string' || !keyPattern.test(secret)))) return
    const config = { url: normalizeEndpoint(url), ...(typeof secret === 'string' && { secret }) }
    this.reset(config)
    void this.probe()
  }

  private async selected(input: SettingsInput, reuse = false) {
    const url = normalizeEndpoint(input.url)
    if (reuse) {
      if (input.apiKey !== undefined || this.config?.url !== url || !this.config.secret) {
        throw codedError('invalid_params', '只能为当前 Hindsight 地址复用已保存的 API Key')
      }
      return { url, key: await this.getKey(this.config), secret: this.config.secret }
    }
    if (input.apiKey !== undefined && typeof input.apiKey !== 'string') throw codedError('invalid_params', 'Hindsight API Key 格式无效')
    return { url, key: input.apiKey?.trim() || undefined }
  }

  async test(input: SettingsInput & { useSavedApiKey?: boolean }) {
    await this.ready
    try {
      const { url, key } = await this.selected(input, input.useSavedApiKey)
      const client = new HindsightClient(url, key)
      await client.health()
      return { ok: true, bankCount: (await client.banks()).length }
    } catch (error) { return { ok: false, error: detail(error) } }
  }

  configure(input: SettingsInput & { keepSavedApiKey?: boolean }) {
    return this.serialize(async () => {
      const { url, key, secret } = await this.selected(input, input.keepSavedApiKey)
      const previous = await this.keys()
      const next = secret ?? (key ? 'hindsight.api-key.' + randomUUID() : undefined)
      const config: Config = { url, ...(next && { secret: next }) }
      try {
        if (next && key && next !== secret) {
          await this.host.storage.set(KEY_INDEX, [...previous, next])
          await this.host.secrets.set(next, key)
        }
        await this.host.storage.set(CONFIG, next ? { url, secret: next } : { url })
      } catch {
        if (next && next !== secret) await this.prune([...previous, next], this.config?.secret).catch(() => {})
        throw codedError('hindsight_secret', '无法保存 Hindsight 设置，请检查插件存储与密钥授权')
      }
      this.reset(config)
      this.client = new HindsightClient(url, key, this.connection.signal)
      await this.prune(previous, next)
      await this.probe()
    })
  }

  disconnect() {
    return this.serialize(async () => {
      const keys = await this.keys()
      await this.host.storage.delete(CONFIG)
      this.reset(null)
      await this.prune(keys)
    })
  }

  private offline(error: unknown) {
    const { bankCount, ...status } = this.snapshot
    this.post({ ...status, connected: false, lastError: detail(error) })
  }

  private async probe() {
    const attempt = this.connection
    try {
      await this.use(async client => {
        await client.health()
        const banks = await client.banks()
        if (attempt === this.connection && !attempt.signal.aborted) {
          this.post({ ...this.snapshot, connected: true, bankCount: banks.length, lastError: null })
        }
      }, false)
    } catch (error) {
      if (this.config && attempt === this.connection && !attempt.signal.aborted) this.offline(error)
    }
  }

  async use<T>(work: (client: HindsightClient) => Promise<T>, observe = true): Promise<T> {
    await this.ready
    const config = this.config
    const attempt = this.connection
    if (!config) throw codedError('hindsight_not_configured', '请先在设置中配置 Hindsight')
    const current = () => {
      if (attempt !== this.connection || attempt.signal.aborted) throw codedError('conflict', 'Hindsight 配置已变更')
    }
    try {
      let client = this.client
      if (!client) {
        const key = await this.getKey(config)
        current()
        client = this.client = new HindsightClient(config.url, key, attempt.signal)
      }
      const result = await work(client)
      current()
      if (observe && !this.snapshot.connected) this.post({ ...this.snapshot, connected: true, lastError: null })
      return result
    } catch (error) {
      current()
      if (observe && /^hindsight_(?:auth|unavailable|secret|response)$/.test((error as {code?: string})?.code ?? '')) this.offline(error)
      throw error
    }
  }

  dispose() { this.connection.abort() }
}
