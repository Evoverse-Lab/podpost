// The signed-in identity and the saved-session hand-off.
import { createHash } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { credentialNotice, type BackendConfig, type HindsightStatus, type SessionState, type WsState } from './protocol'
import { backendCapabilities, readBackendConfig } from './backend'
import type { McpCredential } from './mcp-installer'
import { SECRET_READ_ERRORS, type TokenStore } from './token-store'
import { asTrimmedString, codedError } from './util'

// Only the intended owner and a digest are journaled across Orca's two stores.
const CHANGE_KEY = 'session.change'
const digest = (token: string) => createHash('sha256').update(token).digest('hex')
const USERNAME_KEY = 'username'
const BACKEND_KEY = 'session.backend'
const publicConfig = (config: BackendConfig): Record<string, string> => ({
  backend: config.backend, serverUrl: config.serverUrl
})

export type SessionDeps = {
  prepare: () => Promise<void>
  clearKnowledge: () => Promise<void>
  storage: OrcaWorkerApi['storage']
  tokens: TokenStore
  account: { write(credential: McpCredential, current: () => boolean): Promise<void>; clear(): void }
  disconnect: () => void
  verify: (token: string, config: BackendConfig, owner: string) => Promise<void>
  connect: (token: string, username: string) => void
  changed: (username: string) => void
  statusBar: () => Promise<void>
  log: (message: string) => void
  retryMs?: number
}

export class SessionService {
  username: string | null = null
  hasToken: boolean | null = null
  config: BackendConfig | null = null
  private pending = Promise.resolve()
  private restoring?: Promise<void>
  private retry?: ReturnType<typeof setTimeout>
  private attempts = 0
  private tokenError?: string
  private accountRetry?: ReturnType<typeof setTimeout>
  private accountEpoch = 0
  private disposed = false
  private syncError = ''

  constructor(private readonly deps: SessionDeps) {}

  // Restoring and saving can both finalize a credential change. Serialize them.
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pending.then(work)
    this.pending = result.then(() => {}, () => {})
    return result
  }

  private retryLater(): void {
    clearTimeout(this.retry)
    if (this.disposed) return
    const delay = Math.min(30_000, (this.deps.retryMs ?? 3000) * 2 ** Math.min(this.attempts++, 4))
    this.retry = setTimeout(() => {
      this.retry = undefined
      void this.restore()
    }, delay)
  }

  private stopRetry(): void {
    clearTimeout(this.retry)
    this.retry = undefined
    this.attempts = 0
  }

  private stopAccountSync(): void {
    this.accountEpoch++
    clearTimeout(this.accountRetry)
  }

  private sync(token: string | null): void {
    this.stopAccountSync()
    const { username, accountEpoch, config } = this
    const current = () => !this.disposed && accountEpoch === this.accountEpoch
    const attempt = async () => {
      if (!current()) return
      let error = ''
      try {
        if (username && token && config?.serverUrl) {
          await this.deps.account.write({ owner: username, url: config.serverUrl, backend: config.backend, token }, current)
        }
        // An explicit logout or account switch clears the exported credential.
        // Restoring a signed-out profile must not touch a previous installation.
      } catch {
        error = '内置 MCP 账号同步失败，请检查 ~/.podpost/plugin-account 的所有者和访问权限。'
      }
      if (!current()) return
      if (error !== this.syncError) {
        this.syncError = error
        if (error) this.deps.log('warn session MCP 账号同步失败，将独立重试')
        this.deps.changed(username ?? '')
      }
      if (error) this.accountRetry = setTimeout(() => { void attempt() }, this.deps.retryMs ?? 3000)
    }
    void attempt()
  }

  restore(force = false): Promise<void> {
    this.restoring ??= this.enqueue(() => this.restoreOnce(force)).finally(() => { this.restoring = undefined })
    return this.restoring
  }

  private async restoreOnce(force: boolean): Promise<void> {
    if (this.disposed || (!force && this.hasToken !== null)) return
    clearTimeout(this.retry)
    this.retry = undefined
    const recovering = this.attempts > 0 || this.tokenError !== undefined
    const previous = this.hasToken
    let stage = 'session_storage'
    let token: string | null
    try {
      const change = await this.deps.storage.get(CHANGE_KEY)
      if (change === 'logout') await this.finishLogout()
      this.username = asTrimmedString(await this.deps.storage.get(USERNAME_KEY)) || null
      this.config = readBackendConfig(await this.deps.storage.get(BACKEND_KEY))
      if (!this.config) this.username = null
      stage = 'local_prepare'
      await this.deps.prepare()
      stage = 'secrets_error'
      token = await this.deps.tokens.read()
      stage = 'session_storage'
      if (change && typeof change === 'object' && !Array.isArray(change)) {
        const intended = readBackendConfig(change.config)
        if (intended && token && change.digest === digest(token) && typeof change.owner === 'string') {
          await this.deps.storage.set(USERNAME_KEY, change.owner)
          await this.deps.storage.set(BACKEND_KEY, publicConfig(intended))
          this.username = change.owner
          this.config = intended
          await this.deps.prepare()
        }
        await this.deps.storage.delete(CHANGE_KEY)
      }
      await this.deps.tokens.discardCandidate()
    } catch (error) {
      if (this.disposed) return
      const code = (error as { code?: string } | null)?.code
      if (stage === 'secrets_error' && (code === 'secrets_timeout' || code === 'keyring_unavailable')) stage = code
      const detail = stage === 'session_storage' || stage === 'local_prepare'
        ? '本地会话暂时无法恢复，将自动重试。'
        : SECRET_READ_ERRORS[stage as keyof typeof SECRET_READ_ERRORS]
      const changed = previous !== null || this.tokenError !== detail
      this.hasToken = null
      this.tokenError = detail
      if (previous) {
        this.stopAccountSync()
        this.deps.disconnect()
      }
      this.retryLater()
      if (changed) {
        this.deps.log(`warn session restore ${stage}: ${detail}`)
        this.deps.changed(this.username ?? '')
      }
      return
    }
    if (this.disposed) return
    this.stopRetry()
    this.tokenError = undefined
    this.hasToken = Boolean(token && this.config && this.username)
    this.sync(this.hasToken ? token : null)
    if (this.username && token && this.config?.serverUrl) {
      this.deps.connect(token, this.username)
    } else if (previous) this.deps.disconnect()
    if (recovering) this.deps.log('session restore: 凭据读取已恢复')
    if (recovering || force) this.deps.changed(this.username ?? '')
    await this.deps.statusBar()
  }

  require(): string {
    if (!this.username) throw codedError('conflict', '请先在设置中填写用户名')
    return this.username
  }

  requireCredentials(): void {
    const notice = credentialNotice(this.username, this.hasToken)
    if (notice) throw codedError('conflict', notice)
    if (!this.config || !this.username || !this.hasToken) throw codedError('unauthorized', '请先登录 Podpost')
  }

  state(ws: WsState, hindsight: HindsightStatus): SessionState {
    return { username: this.username, hasToken: this.hasToken, ws, tokenStore: 'keyring',
      ...(this.syncError && { syncError: this.syncError }), ...(this.tokenError && { tokenError: this.tokenError }),
      ...(this.config ?? { backend: null }), hindsight, capabilities: backendCapabilities(hindsight.configured) }
  }

  save({ username, token: saved }: { token: string; username: string }, config: BackendConfig): Promise<{ ok: true }> {
    return this.enqueue(async () => {
      if (!asTrimmedString(username) || !asTrimmedString(saved)) throw codedError('invalid_params', '登录凭据无效')
      const verify = (stored: string) => this.deps.verify(stored, config, username)
      let changing = false
      const begin = async () => {
        this.deps.account.clear()
        this.stopAccountSync()
        changing = true
        await this.deps.storage.set(CHANGE_KEY, { owner: username, digest: digest(saved), config: publicConfig(config) })
      }
      try {
        await this.deps.tokens.writeVerified(saved, verify, begin)
        this.deps.disconnect()
        await this.deps.storage.set(USERNAME_KEY, username)
        await this.deps.storage.set(BACKEND_KEY, publicConfig(config))
        this.username = username
        this.config = config
        await this.deps.prepare()
        await this.deps.storage.delete(CHANGE_KEY)
      } catch (error) {
        if (changing) this.recoverChange()
        throw error
      }
      this.stopRetry()
      this.tokenError = undefined
      this.username = username
      this.hasToken = true
      this.sync(saved)
      this.deps.connect(saved, username)
      this.deps.changed(username)
      await this.deps.statusBar()
      return { ok: true }
    })
  }

  private recoverChange(): void {
    this.stopAccountSync()
    this.username = null
    this.hasToken = null
    this.deps.disconnect()
    this.retryLater()
  }

  private async finishLogout(): Promise<void> {
    await this.deps.tokens.clear()
    await this.deps.clearKnowledge()
    await this.deps.storage.delete(USERNAME_KEY)
    await this.deps.storage.delete(CHANGE_KEY)
  }

  logout(): Promise<{ ok: true }> {
    return this.enqueue(async () => {
      this.deps.account.clear()
      this.stopAccountSync()
      try {
        await this.deps.storage.set(CHANGE_KEY, 'logout')
        await this.finishLogout()
      } catch {
        this.recoverChange()
        throw codedError('unavailable', '退出账号尚未完成，请检查插件凭据权限后重试')
      }
      this.stopRetry()
      this.username = null
      this.hasToken = false
      this.syncError = ''
      this.tokenError = undefined
      this.deps.disconnect()
      this.deps.changed('')
      await this.deps.statusBar()
      return { ok: true }
    })
  }

  dispose(): void {
    this.disposed = true
    this.stopRetry()
    this.stopAccountSync()
  }
}
