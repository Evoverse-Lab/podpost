import { t } from '../i18n'
// 待审批 and the card editor: drafts, approval, and the editor fields the compose screen
// binds to. The editor is where a draft is revised, so the two share one store.
import type { ChatMessage, SharedCard, Work } from '../../protocol'
import { problem } from '../bridge'
import { parseTags } from '../format'
import type { DeskState, Editor } from './core'

const replySource = (card: SharedCard) => card.tags.find(tag => tag.startsWith('re:'))?.slice(3)
const blankCard = (): SharedCard => ({ kind: 'todo', title: '', content: '', tags: [] })

export class ReviewStore {
  private workEpoch = 0
  private cardSubmissions = new Map<string, { payload: string; id: string }>()

  constructor(private readonly core: DeskState) {}

  /** The owner changed: a work load already in flight belongs to the old owner. */
  invalidate(): void {
    this.workEpoch += 1
  }

  async loadWork(): Promise<void> {
    const epoch = ++this.workEpoch
    try {
      const work = await this.core.request<Work>('work.list')
      if (epoch === this.workEpoch) this.core.update((s) => { s.work = work; s.workError = '' })
    } catch (error) {
      if (epoch === this.workEpoch) this.core.update((s) => { s.workError = problem(error) })
    } finally {
      if (epoch === this.workEpoch) this.core.update((s) => { s.workBusy = false })
    }
  }

  startCard(to: string, options: { draft?: Editor['draft']; card?: SharedCard; replyTo?: string; preview?: boolean } = {}): void {
    const key = this.core.key(to)
    const card = options.draft?.card ?? options.card ?? this.core.s.cards[key] ?? blankCard()
    const replyTo = options.replyTo ?? (options.draft ? replySource(card) : undefined)
    this.core.update((s) => {
      s.editor = {
        to, replyTo,
        draft: options.draft,
        origin: s.tab,
        card,
        tags: card.tags.filter(tag => tag !== 're:' + replyTo).join(', '),
        dirty: !!options.card && !options.draft,
        preview: options.preview ?? false,
        leaving: false,
        error: '',
        busy: false
      }
    })
    this.core.session.reportPresence()
  }

  replyTo(message: ChatMessage): void {
    if (!message.card || message.from === this.core.s.username || message.to !== this.core.s.username) return
    const saved = this.core.s.cards[this.cardKey(message.from, message.id)]
    this.startCard(message.from, { replyTo: message.id, card: saved ?? {
      kind: 'info', title: 'Re: ' + message.card.title, content: '', tags: ['re:' + message.id]
    } })
  }

  closeEditor(): void {
    const nextTab = this.core.s.editor?.nextTab
    this.core.update((s) => {
      s.editor = null
    })
    if (nextTab) this.core.session.choose(nextTab)
    this.core.session.reportPresence()
    this.core.session.confirm(true)
  }

  updateEditor(change: Partial<Editor>): void {
    const editor = this.core.s.editor
    if (!editor) return
    this.core.update((s) => {
      s.editor = { ...editor, ...change }
    })
  }

  editorCard(editor: Editor): SharedCard {
    return {
      ...editor.card,
      title: editor.card.title.trim(),
      content: editor.card.content.trim(),
      tags: [...new Set([...(editor.replyTo ? ['re:' + editor.replyTo] : []), ...parseTags(editor.tags)])]
    }
  }

  private cardKey(peer: string, replyTo?: string) {
    return this.core.key(peer, replyTo)
  }

  async saveCard(send: boolean): Promise<void> {
    const editor = this.core.s.editor
    if (!editor || editor.busy) return
    const card = this.editorCard(editor)
    const key = this.cardKey(editor.to, editor.replyTo)
    if (send && (editor.draft || !card.title || !card.content || this.core.s.ws !== 'connected')) return
    this.updateEditor({ busy: true, error: '' })
    try {
      if (editor.draft) {
        await this.core.request('draft.save', { id: editor.draft.id, version: editor.draft.version, card })
        await this.loadWork()
      } else if (send) {
        const owner = this.core.accountKey
        const payload = JSON.stringify([editor.to, card])
        const prior = this.cardSubmissions.get(key)
        const id = prior?.payload === payload ? prior.id : crypto.randomUUID()
        this.cardSubmissions.set(key, { payload, id })
        const sent = await this.core.chat.sendCard(editor.to, card, id)
        this.cardSubmissions.delete(key)
        if (editor.replyTo && sent.memoryId) this.rememberReply(owner, sent.memoryId, editor.replyTo)
        if (this.cardKey(editor.to, editor.replyTo) !== key) return
        this.core.update((s) => {
          const cards = { ...s.cards }
          delete cards[key]
          s.cards = cards
        })
      } else {
        this.core.update((s) => { s.cards = { ...s.cards, [key]: card } })
      }
      if (this.cardKey(editor.to, editor.replyTo) === key && this.core.s.editor) this.closeEditor()
      if (send) {
        this.core.ui.toast(t("已发送给 {0}", editor.to))
        this.confirmReplies()
      }
    } catch (error) {
      if (this.cardKey(editor.to, editor.replyTo) === key && this.core.s.editor) this.updateEditor({ busy: false, error: problem(error) })
      if (editor.draft) void this.loadWork()
    }
  }

  // card.send acknowledges the outbox. Only its later 'sent' snapshot confirms delivery.
  // Keep the exact outgoing ID across panel reloads, including failed sends awaiting retry.
  private pendingReplies = new Map<string, string>()
  private replyReceipts = new Map<string, { source: string; work: Promise<void> }>()
  private withdrawn = new Set<string>()

  private replyKey(owner: string, outgoingId: string) {
    return 'podpost:manual-reply:' + JSON.stringify([owner, outgoingId])
  }

  private readReceipt(key: string) {
    try { return globalThis.localStorage?.getItem(key) ?? undefined } catch { return undefined }
  }

  private writeReceipt(key: string, value?: string) {
    try {
      if (value) globalThis.localStorage?.setItem(key, value)
      else globalThis.localStorage?.removeItem(key)
    } catch { /* In-memory for storage-restricted frames. */ }
  }

  private rememberReply(owner: string, outgoingId: string, sourceId: string) {
    const key = this.replyKey(owner, outgoingId)
    this.pendingReplies.set(key, sourceId)
    this.writeReceipt(key, sourceId)
  }

  private forgetReply(key: string) {
    this.pendingReplies.delete(key)
    this.writeReceipt(key)
  }

  confirmReplies(): void {
    const { messages, username } = this.core.s
    const owner = this.core.accountKey
    for (const reply of messages) {
      if (reply.from !== username || reply.sendState !== 'sent' || !reply.card?.tags.some(tag => tag.startsWith('re:'))) continue
      const key = this.replyKey(owner, reply.id)
      if (this.replyReceipts.has(key)) continue
      const sourceId = this.pendingReplies.get(key) ?? this.readReceipt(key)
      if (!sourceId) continue
      const source = messages.find(m => m.id === sourceId && m.type === 'card' && m.threadId === reply.threadId &&
        m.from === reply.to && m.from !== username && m.to === username)
      if (!source) continue
      const undoKey = 'podpost:undo-receipt:' + this.core.key(sourceId)
      if (source.handled || this.withdrawn.has(undoKey) || this.readReceipt(undoKey)) {
        this.forgetReply(key)
        continue
      }
      // A manual undo waits for this write, so an older automatic receipt cannot win.
      const work = this.core.request('card.markHandled', { id: sourceId, handled: true })
        .then(() => this.forgetReply(key))
        .catch(error => {
          if (owner === this.core.accountKey && !this.withdrawn.has(undoKey)) {
            this.core.ui.toast(t('回复已发送，原卡未标为已处理：') + problem(error), 'error')
          }
        }).finally(() => { this.replyReceipts.delete(key) })
      this.replyReceipts.set(key, { source: undoKey, work })
    }
  }

  async markHandled(id: string, handled: boolean): Promise<void> {
    const undoKey = 'podpost:undo-receipt:' + this.core.key(id)
    try {
      if (!handled) {
        this.withdrawn.add(undoKey)
        this.writeReceipt(undoKey, '1')
        const pending = [...this.replyReceipts.values()].filter(entry => entry.source === undoKey)
        if (pending.length) await Promise.all(pending.map(entry => entry.work))
        if (undoKey !== 'podpost:undo-receipt:' + this.core.key(id)) return
      }
      await this.core.request('card.markHandled', { id, handled })
      if (handled) {
        this.withdrawn.delete(undoKey)
        this.writeReceipt(undoKey)
      }
    } catch (error) {
      this.core.ui.toast(problem(error), 'error')
    }
  }

  private async sendApproved(id: string, version: number, card: SharedCard) {
    const owner = this.core.accountKey
    const { memoryId } = await this.core.request<{ memoryId: string | null }>('draft.approve', { id, version }, 60000)
    const source = replySource(card)
    if (source && memoryId) {
      this.rememberReply(owner, memoryId, source)
      this.confirmReplies()
    }
  }

  async approveDraft(draft: { id: string; version: number; to: string; card: SharedCard }): Promise<void> {
    if (this.core.s.draftBusy) return
    this.core.update((s) => { s.draftBusy = draft.id })
    try {
      await this.sendApproved(draft.id, draft.version, draft.card)
      await this.loadWork()
      this.core.ui.toast(t("已批准并发送给 {0}", draft.to))
    } catch (error) {
      this.core.ui.toast(problem(error), 'error')
      await this.loadWork()
    } finally {
      this.core.update((s) => { s.draftBusy = '' })
    }
  }

  async rejectDraft(draft: { id: string; version: number; to: string; card: SharedCard }): Promise<void> {
    if (this.core.s.draftBusy) return
    this.core.update((s) => { s.draftBusy = draft.id })
    try {
      await this.core.request('draft.reject', { id: draft.id, version: draft.version }, 60000)
      await this.loadWork()
      this.startCard(draft.to, { card: draft.card, replyTo: replySource(draft.card) })
      this.core.ui.toast(t('已退回修改，可编辑后重新发送'))
    } catch (error) {
      this.core.ui.toast(problem(error), 'error')
      await this.loadWork()
    } finally {
      this.core.update((s) => { s.draftBusy = '' })
    }
  }

  async approveEditor(): Promise<void> {
    const editor = this.core.s.editor
    const draft = editor?.draft
    if (!editor || !draft) return
    const current = this.core.s.work.drafts.find((item) => item.id === draft.id)
    if (!current) {
      this.updateEditor({ error: t('此草稿已不在待审批中') })
      return
    }
    this.updateEditor({ busy: true, error: '' })
    try {
      const saved = await this.core.request<{ version: number }>('draft.save', {
        id: draft.id,
        version: current.version,
        card: this.editorCard(editor)
      })
      await this.sendApproved(draft.id, saved.version, this.editorCard(editor))
      await this.loadWork()
      this.closeEditor()
      this.core.ui.toast(t("已批准并发送给 {0}", current.to))
    } catch (error) {
      this.updateEditor({ busy: false, error: problem(error) })
      await this.loadWork()
    }
  }

  async rejectEditor(): Promise<void> {
    const editor = this.core.s.editor
    const draft = editor?.draft
    if (!editor || !draft) return
    const current = this.core.s.work.drafts.find((item) => item.id === draft.id)
    if (!current) {
      this.updateEditor({ error: t('此草稿已不在待审批中') })
      return
    }
    await this.rejectDraft(current)
  }
}
