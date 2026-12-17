// Podpost credentials are stored in Orca secrets.
import type { OrcaWorkerApi } from 'orca/worker'
import { CREDENTIALS_UNAVAILABLE } from './protocol'
import { codedError } from './util'

const TOKEN_KEY = 'podpost_token'
const CANDIDATE_KEY = 'podpost_token.pending'
const READ_TIMEOUT_MS = 10_000
export const SECRET_READ_ERRORS = {
  secrets_timeout: '读取登录凭据超时，将自动重试。',
  secrets_error: CREDENTIALS_UNAVAILABLE,
  keyring_unavailable: '系统钥匙串暂不可用，请解锁后重试。'
} as const

export class TokenStore {
  constructor(private readonly orca: OrcaWorkerApi, private readonly readTimeoutMs = READ_TIMEOUT_MS) {}

  private async writable(): Promise<boolean> {
    try {
      const protection = await this.orca.host.call('secrets.protection', {})
      return protection?.status !== 'unavailable'
    } catch (error) {
      if ((error as { code?: string })?.code === 'unknown_method') return true
      throw codedError('unavailable', CREDENTIALS_UNAVAILABLE)
    }
  }

  read(): Promise<string | null> { return this.secret(TOKEN_KEY) }

  // A worker that stopped during verification may have left a candidate behind.
  // Only the committed key can ever be used to start a session.
  async discardCandidate(): Promise<void> {
    await this.orca.secrets.delete(CANDIDATE_KEY).catch(() => {})
  }

  async writeVerified(token: string, verify: (stored: string) => Promise<void>, beforeCommit: () => Promise<void>): Promise<void> {
    if (!(await this.writable())) throw codedError('unavailable', '系统钥匙串不可用，请解锁或配置后再保存 Token')
    // Verify the stored value without replacing a working credential on HTTP failure.
    await this.setSecret(CANDIDATE_KEY, token)
    try {
      const stored = await this.secret(CANDIDATE_KEY)
      if (stored !== token) throw codedError('unavailable', 'Orca 写入后未能读回相同的 Token')
      await verify(stored)
      await beforeCommit()
      await this.setSecret(TOKEN_KEY, stored)
    } finally {
      await this.discardCandidate()
    }
  }

  async clear(): Promise<void> {
    await this.orca.secrets.delete(CANDIDATE_KEY)
    await this.orca.secrets.delete(TOKEN_KEY)
  }

  private async secret(key: string): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        this.orca.secrets.get(key).catch(error => {
          const code = (error as { code?: unknown } | null)?.code
          const reason = error instanceof Error ? error.message : ''
          if (/timeout|timed.out/i.test(String(code ?? '')) || /\b(?:timed out|timeout)\b/i.test(reason)) {
            throw codedError('secrets_timeout', SECRET_READ_ERRORS.secrets_timeout)
          }
          if (/keychain|keyring|interaction not allowed|钥匙串|密钥环/i.test(String(code ?? '') + ' ' + reason)) {
            throw codedError('keyring_unavailable', SECRET_READ_ERRORS.keyring_unavailable)
          }
          throw codedError('secrets_error', SECRET_READ_ERRORS.secrets_error)
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(codedError('secrets_timeout', SECRET_READ_ERRORS.secrets_timeout)), this.readTimeoutMs)
        })
      ])
    } finally { clearTimeout(timer) }
  }

  private async setSecret(key: string, token: string): Promise<void> {
    try {
      await this.orca.secrets.set(key, token)
    } catch (error) {
      const denied = /consent|not enabled|permission|denied/i.test(String(error))
      throw codedError('unavailable', denied ? 'Orca 未授权写入登录凭据，请检查插件授权' : 'Orca 无法写入登录凭据，请检查系统钥匙串')
    }
  }

}
