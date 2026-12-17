import { t } from '../i18n'
import type { HindsightStatus, SessionState } from '../../protocol'
import { problem } from '../bridge'
import { endpointIdentity, httpEndpoint } from '../endpoint'
import type { DeskState } from './core'

export const unconfiguredHindsight: HindsightStatus = {
  configured: false, connected: false, url: null, hasApiKey: false
}

type Operation = 'test' | 'configure' | 'disconnect'

export class HindsightStore {
  expanded = false
  url = ''
  apiKey = ''
  busy: Operation | null = null
  result: { ok: boolean; text: string } | null = null

  constructor(private readonly core: DeskState) {}

  get status() { return this.core.s.hindsight }

  get reusesKey() {
    const { url, hasApiKey } = this.status
    return !!(hasApiKey && url && endpointIdentity(url) === endpointIdentity(this.url))
  }

  resetDraft() {
    this.url = this.status.url ?? ''
    this.apiKey = ''
    this.result = null
  }

  toggle() {
    if (this.busy) return
    this.expanded = !this.expanded
    this.resetDraft()
    this.core.update(() => {})
  }

  resetView() {
    if (this.busy) return
    this.expanded = false
    this.resetDraft()
  }

  async run(operation: Operation) {
    if (this.busy) return
    const url = httpEndpoint(this.url)
    if (operation !== 'disconnect' && !url) {
      this.result = { ok: false, text: t('请输入有效的 HTTP(S) 地址，地址中不能包含凭据、查询参数或片段。') }
      this.core.update(() => {})
      return
    }
    if (operation === 'disconnect' && !this.status.configured) return
    const identity = this.core.accountKey
    const current = () => identity === this.core.accountKey
    const apiKey = this.apiKey.trim()
    const reuse = !apiKey && this.reusesKey
    this.busy = operation
    this.result = null
    this.core.update(() => {})
    try {
      if (operation === 'test') {
        const result = await this.core.request<{ ok: boolean; bankCount?: number; error?: string }>(
          'hindsight.test', { url, ...(apiKey ? { apiKey } : reuse ? { useSavedApiKey: true } : {}) }, 30_000)
        if (current()) this.result = {
          ok: result.ok, text: result.ok ? t('连接测试通过') + (result.bankCount === undefined ? '' : ' · ' + result.bankCount + t(' 个知识库'))
            : result.error ?? t('无法连接 Hindsight')
        }
      } else {
        const snapshot = operation === 'configure'
          ? await this.core.request<SessionState>('hindsight.configure', { url,
            ...(apiKey ? { apiKey } : reuse ? { keepSavedApiKey: true } : {}) }, 30_000)
          : await this.core.request<SessionState>('hindsight.disconnect', undefined, 30_000)
        if (!current()) return
        void this.core.session.load(snapshot, { refreshKnowledge: true, showMessages: operation === 'disconnect' })
        this.resetDraft()
        if (operation === 'disconnect') this.expanded = false
      }
    } catch (error) {
      if (current()) this.result = { ok: false, text: problem(error) }
    } finally {
      this.busy = null
      this.core.update(() => {})
    }
  }
}
