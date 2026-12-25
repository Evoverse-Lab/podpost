import type { OrcaWorkerApi } from 'orca/worker'
import { compactCardForCache, putCriticalJson, truncateUtf8 } from './bounded-storage'
import type { PrivateTask, ReviewDraft, SharedCard, Work } from './protocol'

/** orca.storage key of the task ids already told their result file is missing. */
export const MISSING_KEY = 'result-missing'
export const WORK_KEY = 'work:v2'
export const WORK_BUDGET = 96 * 1024
export const MISSING_BUDGET = 16 * 1024
export const MISSING_TTL_MS = 7 * 86_400_000
const MISSING_LIMIT = 100
const COMPLETED_KEEP_LIMIT = 30

export function normalizeCard(card: SharedCard): SharedCard {
  return { kind: card.kind === 'todo' ? 'todo' : 'info', title: card.title.trim(), content: card.content.trim(), tags: [...new Set(card.tags.map(tag => tag.trim()).filter(Boolean))] }
}

export function compactWork(work: Work): Work {
  const activeTasks = work.tasks.filter(task => !task.resultHandled)
  const completedTasks = work.tasks
    .filter(task => task.resultHandled)
    .sort((a, b) => b.at - a.at)
    .slice(0, COMPLETED_KEEP_LIMIT)
    .map(task => ({ ...task, prompt: truncateUtf8(task.prompt, 512) }))

  const pendingDrafts = work.drafts.filter(draft => !draft.handled)
  const handledDrafts = work.drafts
    .filter(draft => !!draft.handled)
    .sort((a, b) => (b.handled?.at ?? b.at) - (a.handled?.at ?? a.at))
    .slice(0, COMPLETED_KEEP_LIMIT)
    .map(draft => ({
      ...draft,
      request: truncateUtf8(draft.request, 512),
      card: compactCardForCache(draft.card, 1024)
    }))

  return {
    tasks: [...activeTasks, ...completedTasks],
    drafts: [...pendingDrafts, ...handledDrafts]
  }
}

export function pruneWorkForBudget(work: Work): Work | null {
  const handled = work.drafts.filter(d => !!d.handled)
  if (handled.length > 0) {
    handled.sort((a, b) => (b.handled?.at ?? b.at) - (a.handled?.at ?? a.at))
    const keep = handled.slice(0, Math.max(0, Math.floor(handled.length / 2)))
    return { ...work, drafts: [...work.drafts.filter(d => !d.handled), ...keep] }
  }
  const completed = work.tasks.filter(t => t.resultHandled)
  if (completed.length > 0) {
    completed.sort((a, b) => b.at - a.at)
    const keep = completed.slice(0, Math.max(0, Math.floor(completed.length / 2)))
    return { ...work, tasks: [...work.tasks.filter(t => !t.resultHandled), ...keep] }
  }
  // Last resort: drop oldest pending draft only if still over budget with multiple pending drafts.
  if (work.drafts.length > 1) {
    const sorted = [...work.drafts].sort((a, b) => a.at - b.at)
    return { ...work, drafts: sorted.slice(1) }
  }
  return null
}

export function pruneMissingNotices(notices: Record<string, number>, now = Date.now()): Record<string, number> {
  const cutoff = now - MISSING_TTL_MS
  const fresh = Object.entries(notices)
    .filter(([, at]) => typeof at === 'number' && Number.isFinite(at) && at >= cutoff)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MISSING_LIMIT)
  return Object.fromEntries(fresh)
}

export class WorkStore {
  private tail: Promise<unknown> = Promise.resolve()
  constructor(private readonly orca: OrcaWorkerApi) {}

  private async all(): Promise<Work> {
    const stored = await this.orca.storage.get(WORK_KEY) as Work | null
    if (stored && typeof stored === 'object' && Array.isArray(stored.tasks) && Array.isArray(stored.drafts)) {
      return { tasks: [...stored.tasks], drafts: [...stored.drafts] }
    }
    return { tasks: [], drafts: [] }
  }

  async list(owner: string | null): Promise<Work> {
    await this.tail
    const work = await this.all()
    const drafts = work.drafts.filter(draft => draft.owner === owner).sort((a, b) => a.at - b.at)
    const handledDrafts = drafts.filter(draft => draft.handled)
    return {
      tasks: work.tasks.filter(task => task.owner === owner),
      drafts: drafts.filter(draft => !draft.handled),
      ...(handledDrafts.length ? { handledDrafts } : {})
    }
  }

  private change<T>(action: (work: Work) => { owner: string; result: T } | null | Promise<{ owner: string; result: T }>): Promise<T | undefined> {
    const write = this.tail.then(async () => {
      const work = await this.all()
      const changed = await action(work)
      if (!changed) return
      const compacted = compactWork(work)
      await putCriticalJson(this.orca.storage, WORK_KEY, compacted, {
        maxBytes: WORK_BUDGET,
        prune: pruneWorkForBudget
      })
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
      const now = Date.now()
      const raw = (await this.orca.storage.get(MISSING_KEY) as Record<string, number> | null) ?? {}
      const notices = pruneMissingNotices(raw, now)
      if (notices[taskId] !== undefined) return false
      notices[taskId] = now
      await putCriticalJson(this.orca.storage, MISSING_KEY, pruneMissingNotices(notices, now), {
        maxBytes: MISSING_BUDGET,
        prune: current => {
          const entries = Object.entries(current).sort((a, b) => b[1] - a[1])
          if (entries.length <= 1) return null
          return Object.fromEntries(entries.slice(0, Math.floor(entries.length / 2)))
        }
      })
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
