// Review drafts: approving sends the card, rejecting returns it for revision.
import type { ChatService } from './chat'
import type { WorkStore } from './work-store'

export type DraftDeps = {
  ready: () => Promise<void>
  me: () => string
  work: WorkStore
  chat: ChatService
}

export class DraftService {
  constructor(private readonly deps: DraftDeps) {}

  async markHandled(input: { id: string; handled: boolean }): Promise<{ ok: true }> {
    await this.deps.ready()
    const owner = this.deps.me()
    if (!await this.deps.chat.markHandled(owner, input.id, input.handled)) {
      await this.deps.work.markDraftHandled(owner, input.id, input.handled)
    } else {
      await this.deps.chat.statuses.manual(owner, input.id, input.handled)
    }
    return { ok: true }
  }

  /** Approves one review draft: sends its card to the colleague, then clears it. A failed
   *  send keeps the draft so it can be retried; the version check refuses a stale edit. */
  async approve(input: { id: string; version: number }): Promise<{ ok: true; memoryId: string | null }> {
    await this.deps.ready()
    const owner = this.deps.me()
    let memoryId: string | null = null
    const draft = await this.deps.work.remove(owner, input.id, input.version, async current => {
      const sent = await this.deps.chat.sendMessage({ to: current.to, card: current.card })
      memoryId = sent.memoryId
    })
    const source = draft.card.tags.find(tag => tag.startsWith('re:'))?.slice(3)
    if (source) await this.deps.chat.statuses.returned(owner, draft.to, source)
    await this.deps.chat.systemLine(draft.to, `已批准并发送：${draft.card.title}`)
    return { ok: true, memoryId }
  }

  /** Takes a draft back for revision: clears it from 待审批 without sending anything. */
  async reject(input: { id: string; version: number }): Promise<{ ok: true }> {
    await this.deps.ready()
    const owner = this.deps.me()
    const draft = await this.deps.work.remove(owner, input.id, input.version)
    await this.deps.chat.systemLine(draft.to, `已退回修改：${draft.card.title}`)
    return { ok: true }
  }
}
