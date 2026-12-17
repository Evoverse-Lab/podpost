import { t } from '../i18n'
import type { PluginRequestInput, PluginRequestOutput } from 'orca'
import { problem } from '../bridge'
import type { DeskState } from './core'

type ArchiveTarget = { roomId: string; cardId?: string } | { peer: string; cardId: string }

function key(target: ArchiveTarget) {
  return JSON.stringify('peer' in target
    ? ['dm', target.peer, target.cardId] : ['room', target.roomId, target.cardId])
}

export type ArchiveForm = {
  target: ArchiveTarget
  bank: string
  phase: 'select' | 'saving' | 'saved' | 'error'
  feedback: string
}

/** Archive receipts belong to this account and card, independently of room close state. */
export class CardArchives {
  private readonly forms = new Map<string, ArchiveForm>()
  active?: ArchiveForm

  constructor(private readonly core: DeskState) {}

  get(target: ArchiveTarget) { return this.forms.get(key(target)) }

  dismiss() { this.active = undefined }

  clear(roomId?: string) {
    const belongs = (form: ArchiveForm) => 'roomId' in form.target && form.target.roomId === roomId
    if (roomId === undefined || (this.active && belongs(this.active))) this.dismiss()
    if (roomId === undefined) this.forms.clear()
    else for (const [key, form] of this.forms) if (belongs(form)) this.forms.delete(key)
  }

  async open(target: ArchiveTarget) {
    if (!this.core.session.canArchive) return
    const id = key(target)
    if (this.forms.get(id)?.phase === 'saving') return
    this.active = { target, bank: '', phase: 'select', feedback: '' }
    this.forms.set(id, this.active)
    if (!this.core.kb.banksLoaded) await this.core.kb.kbLoadBanks()
    this.core.update(() => {})
  }

  cancel(form: ArchiveForm) {
    if (form.phase === 'saving') return
    this.forms.delete(key(form.target))
    if (this.active === form) this.dismiss()
    this.core.update(() => {})
  }

  private retain(target: ArchiveTarget, bank: string) {
    const request = <K extends 'card.archive' | 'rooms.cardArchive' | 'rooms.threadArchive'>(name: K, input: PluginRequestInput<K>) =>
      this.core.request<PluginRequestOutput<K>>(name, input, 60000)
    if ('peer' in target) return request('card.archive', { id: target.cardId, bank })
    if (target.cardId === undefined) return request('rooms.threadArchive', { roomId: target.roomId, bank })
    return request('rooms.cardArchive', { roomId: target.roomId, cardId: target.cardId, bank })
  }

  async submit(form: ArchiveForm) {
    if (!this.core.session.canArchive) return
    const { target, bank } = form
    const selected = this.core.kb.writableBanks.find(b => b.id === bank)
    const current = () => this.get(target) === form
    if (!current() || !selected || this.core.s.kbBanksBusy || this.core.s.kbBanksError ||
        (form.phase !== 'select' && form.phase !== 'error')) return
    form.phase = 'saving'
    this.core.update(() => {})
    try {
      const result = await this.retain(target, bank)
      if (result?.ok !== true) throw new Error(t('未收到归档确认'))
      form.phase = 'saved'
      form.feedback = selected.name || selected.id
      if (this.active === form) this.dismiss()
    } catch (error) {
      form.phase = 'error'
      form.feedback = problem(error)
    }
    if (current()) this.core.update(() => {})
  }
}
