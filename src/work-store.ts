import type { OrcaWorkerApi } from 'orca/worker'
import type { PrivateTask, ReviewDraft, SharedCard, Work } from './protocol'

/** orca.storage key of the task ids already told their result file is missing. */
const MISSING_KEY = 'result-missing'

export function normalizeCard(card: SharedCard): SharedCard {
  return { kind: card.kind === 'todo' ? 'todo' : 'info', title: card.title.trim(), content: card.content.trim(), tags: [...new Set(card.tags.map(tag => tag.trim()).filter(Boolean))] }
}

export class WorkStore {
  private tail: Promise<unknown> = Promise.resolve()
  constructor(private readonly orca: OrcaWorkerApi) {}

  private async all(): Promise<Work> {
    const stored = await this.orca.storage.get('private-work') as Work | null
    return stored ?? { tasks: [], drafts: [] }
  }

  async list(owner: string | null): Promise<Work> {
    await this.tail
    const work = await this.all()
    const drafts = work.drafts.filter(draft => draft.owner === owner).sort((a,b) => a.at - b.at)
    const handledDrafts = drafts.filter(draft => draft.handled)
    return { tasks: work.tasks.filter(task => task.owner === owner), drafts: drafts.filter(draft => !draft.handled), ...(handledDrafts.length ? { handledDrafts } : {}) }
  }

  private change<T>(action: (work: Work) => { owner: string; result: T } | null | Promise<{ owner: string; result: T }>): Promise<T | undefined> {
    const write = this.tail.then(async () => {
      const work = await this.all()
      const changed = await action(work)
      if (!changed) return
      await this.orca.storage.set('private-work', work)
      this.orca.panels.post('work.changed', { owner: changed.owner })
      return changed.result
    })
    this.tail = write.catch(() => {})
    return write
  }

  add(task: PrivateTask) {
    return this.change(work => { work.tasks.push(task); return { owner: task.owner, result: task } })
  }

  status(terminalId: string, state: string) {
    return this.change(work => {
      const task = work.tasks.find(item => item.terminalId === terminalId)
      if (!task || task.state === state) return null
      task.state = state
      return { owner: task.owner, result: task }
    })
  }

  /** Marks the result of one task handled; returns the task when this call changed it. */
  handled(terminalId: string) {
    return this.change(work => {
      const task = work.tasks.find(item => item.terminalId === terminalId)
      if (!task || task.resultHandled) return null
      task.resultHandled = true
      return { owner: task.owner, result: task }
    })
  }

  /** Records that one task's thread was told its result is missing; false when told before,
   *  so a compensation pass retries the result without repeating the message. */
  noteMissing(taskId: string): Promise<boolean> {
    const write = this.tail.then(async () => {
      const notices = (await this.orca.storage.get(MISSING_KEY) as Record<string, number> | null) ?? {}
      if (notices[taskId] !== undefined) return false
      notices[taskId] = Date.now()
      await this.orca.storage.set(MISSING_KEY, notices)
      return true
    })
    this.tail = write.catch(() => {})
    return write
  }

  /** Appends a review draft; skips when the id already exists (restart compensation). */
  addDraft(draft: ReviewDraft) {
    return this.change(work => {
      if (work.drafts.some(item => item.id === draft.id)) return null
      work.drafts.push(draft)
      return { owner: draft.owner, result: draft }
    })
  }

  async markDraftHandled(owner: string, id: string, handled: boolean): Promise<void> {
    await this.change(work => {
      const draft = work.drafts.find(item => item.owner === owner && item.id === id)
      if (!draft) throw new Error('找不到这张卡片')
      if (!!draft.handled === handled) return null
      if (handled) draft.handled = { at: Date.now() }
      else delete draft.handled
      draft.version++
      return { owner, result: draft }
    })
  }

  async save(owner: string, id: string, version: number, card: SharedCard): Promise<ReviewDraft> {
    const draft = await this.change(work => {
      const current = work.drafts.find(item => item.owner === owner && item.id === id)
      if (!current || current.handled || version !== current.version) throw new Error('此草稿已有新版本或不再可用')
      current.card = normalizeCard(card)
      current.version++
      return { owner, result: current }
    })
    return draft!
  }

  /** Clears one draft from 待审批; a stale version leaves it in place. */
  async remove(owner: string, id: string, version: number, beforeRemove?: (draft: ReviewDraft) => Promise<void>): Promise<ReviewDraft> {
    const draft = await this.change(async work => {
      const index = work.drafts.findIndex(item => item.owner === owner && item.id === id)
      if (index < 0) throw new Error('此草稿已不在待审批中')
      const current = work.drafts[index]!
      if (current.handled || version !== current.version) throw new Error('此草稿已有新版本或不再可用')
      if (beforeRemove) await beforeRemove(current)
      work.drafts.splice(index, 1)
      return { owner, result: current }
    })
    return draft!
  }
}
