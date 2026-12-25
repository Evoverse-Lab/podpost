import { t } from '../i18n'
import type { AgentSetupInfo, BotAutoTriggerSettings, BotTriggerPage, BotTriggerRecord, Room, RoomCardInput, RoomListPage, RoomMessage, RoomMessagePage, RoomPresence, SharedCard } from '../../protocol'
import { CardArchives } from './archives'
import { problem } from '../bridge'
import type { DeskState, Editor } from './core'
import { botChoice, humanChoice, memberChoice, mentionDraft, mentionsOf, peopleForm, recipients, type MentionDraft, type PeopleForm, type Participant, type RoomEditor } from './participants'

type RoomPage = { messages: RoomMessage[]; root?: RoomMessage; hasMore: boolean; revision: number }
type RoomDraft = MentionDraft & { replyTo?: string }
type GroupForm = PeopleForm & { name: string }
export const roomThread = (id: string) => 'room:' + id

// Complete cursor walks are committed atomically so a partial response cannot evict a room.
async function collect<T>(page: (cursor?: string) => Promise<{ items: T[]; next: string | null }>) {
  const items: T[] = [], cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const result = await page(cursor)
    items.push(...result.items)
    if (!result.next) break
    if (!result.items.length || cursors.has(result.next)) throw new Error(t('分页游标未前进'))
    cursors.add(result.next)
    cursor = result.next
  } while (cursor)
  return items
}

export class RoomsStore {
  enabled = false
  list: Room[] = []
  activeRoomId = ''
  localHost = ''
  group: GroupForm | null = null
  drawer = false
  inviting: PeopleForm | null = null
  rename: string | null = null
  presence: RoomPresence | undefined
  triggers: BotTriggerRecord[] = []
  autoTrigger: boolean | null = null
  busy = false
  loading = false
  error = ''
  listError = ''
  pages = new Map<string, RoomPage>()
  private drafts = new Map<string, RoomDraft>()
  private savedEditors = new Map<string, Editor>()
  private listVersion = 0
  private viewVersion = 0
  private messagesChanged = false
  private presenceVersion = 0
  private settingsVersion = 0
  private attempts = new WeakMap<object, { payload: string; id: string; roomId: string }>()
  private reading = ''
  private ownerEpoch = 0

  readonly archives: CardArchives

  constructor(private readonly core: DeskState) { this.archives = new CardArchives(core) }
  get active() { return this.list.find(room => room.id === this.activeRoomId) }
  draw() { this.core.update(() => {}) }
  directory() {
    return [...this.core.s.peers.filter(name => name !== this.core.s.username).map(humanChoice),
      ...(this.core.s.tree?.bots ?? []).map(node => botChoice(node, this.core.s.username))]
  }
  editorChoices(form: RoomEditor) {
    return form.roomId ? (this.list.find(r => r.id === form.roomId)?.members ?? []).map(memberChoice)
      : [humanChoice(this.core.s.username), ...form.people.selected]
  }
  reset() {
    this.ownerEpoch++
    this.archives.clear()
    this.listVersion++
    this.enabled = false
    if (this.core.s.dialog?.roomId) this.core.s.dialog = null
    for (const room of this.list) this.core.chat.attachments.forgetRoom(room.id)
    const editors = [...this.savedEditors.values(), this.core.s.editor]
    for (const editor of editors) {
      if (editor?.room) this.core.chat.attachments.consume(this.fileKey(editor.room))
    }
    this.list = []
    if (this.core.s.editor?.room) this.core.s.editor = null
    if (this.core.s.assign?.to.startsWith('room:')) this.core.s.assign = null
    this.pages.clear()
    this.drafts.clear()
    this.savedEditors.clear()
    this.autoTrigger = null
    this.localHost = ''
    this.listError = ''
    this.busy = false
    this.close(false)
  }
  async initialize() {
    if (!this.core.session.supports('rooms')) return
    const epoch = this.ownerEpoch
    try {
      const info = await this.core.request<AgentSetupInfo>('agent.info')
      if (epoch !== this.ownerEpoch || !this.core.session.supports('rooms')) return
      this.localHost = info.host
      this.enabled = true
      this.draw()
      await Promise.all([this.refresh(), this.settings()])
    } catch (error) {
      if (epoch === this.ownerEpoch) { this.listError = problem(error); this.draw() }
    }
  }
  async settings(value?: boolean) {
    if (!this.core.session.supports('botTriggers')) return
    const epoch = this.ownerEpoch, version = ++this.settingsVersion
    try {
      const data = value === undefined ? await this.core.request<BotAutoTriggerSettings>('rooms.botSettings')
        : await this.core.request<BotAutoTriggerSettings>('rooms.setBotSettings', { autoTrigger: value })
      if (epoch === this.ownerEpoch && version === this.settingsVersion) this.autoTrigger = data.autoTrigger
    } catch (error) { if (epoch === this.ownerEpoch) this.core.ui.toast(problem(error), 'error') }
    this.draw()
  }
  async refresh(forceActive = false) {
    if (!this.enabled) return
    const version = ++this.listVersion
    try {
      const rows = await collect<Room>(async cursor => {
        const page = await this.core.request<RoomListPage>('rooms.list', { cursor })
        return { items: page.rooms, next: page.nextCursor }
      })
      if (version !== this.listVersion) return
      const ids = new Set(rows.map(room => room.id))
      const previous = new Map(this.list.map(room => [room.id, room]))
      for (const room of this.list) if (!ids.has(room.id)) this.evict(room.id)
      this.list = rows.map(row => {
        const current = previous.get(row.id)
        return current && current.revision > row.revision ? current : row
      })
      if (this.active?.dissolvedAt) {
        if (this.core.s.editor?.room?.roomId === this.active.id) this.core.s.editor = null
        if (this.core.s.dialog?.roomId === this.active.id) this.core.s.dialog = null
        this.rename = null
        this.inviting = null
      }
      this.listError = ''
      if (this.active && !this.loading && (forceActive || this.pages.get(this.active.id)?.revision !== this.active.revision)) void this.sync()
    } catch (error) { if (version === this.listVersion) this.listError = problem(error) }
    this.draw()
  }
  private evict(id: string) {
    this.archives.clear(id)
    if (id === this.activeRoomId) this.close(false)
    if (this.core.s.editor?.room?.roomId === id) this.core.s.editor = null
    if (this.core.s.assign?.to === roomThread(id)) this.core.s.assign = null
    this.pages.delete(id)
    this.drafts.delete(id)
    for (const [key, editor] of this.savedEditors) if (editor.room?.roomId === id) {
      this.core.chat.attachments.consume(this.fileKey(editor.room))
      this.savedEditors.delete(key)
    }
    this.core.chat.attachments.forgetRoom(id)
    if (this.core.s.dialog?.roomId === id) this.core.s.dialog = null
  }
  upsert(room: Room) {
    const prev = this.list.find(r => r.id === room.id)
    if (!prev || room.revision > prev.revision) {
      this.listVersion++
      this.list = [...this.list.filter(r => r.id !== room.id), room]
    }
  }
  close(render = true) {
    this.archives.dismiss()
    this.viewVersion++
    this.messagesChanged = false
    this.presenceVersion++
    this.group = null
    this.activeRoomId = ''
    this.presence = undefined
    this.drawer = false
    this.inviting = null
    this.rename = null
    this.triggers = []
    this.error = ''
    this.loading = false
    this.reading = ''
    if (render) { this.draw(); this.core.session.reportPresence() }
  }
  open(room: Room) {
    this.close(false)
    if (this.pages.get(room.id)?.revision !== room.revision) this.pages.delete(room.id)
    this.upsert(room)
    this.core.s.peer = ''
    this.core.s.tab = 'chat'
    this.activeRoomId = room.id
    this.core.session.reportPresence()
    void this.sync()
  }
  newGroup(initial?: Participant) {
    this.close(false)
    this.group = { ...peopleForm(initial), name: '' }
    this.draw()
  }
  private submission(draft: object, body: object, fileKey?: string) {
    const attachments = this.core.chat.attachments
    const files = fileKey && attachments.selection(fileKey)?.items.map(({ spec }) => [spec.name, spec.hash, spec.mime, spec.size])
    const payload = JSON.stringify([body, files])
    const previous = this.attempts.get(draft)
    if (previous?.payload === payload) return previous
    if (previous && fileKey) attachments.renewIds(fileKey)
    const attempt = { payload, id: crypto.randomUUID(), roomId: crypto.randomUUID() }
    this.attempts.set(draft, attempt)
    return attempt
  }
  async create() {
    const form = this.group
    if (!form || !form.name.trim() || [...form.name.trim()].length > 40) return
    await this.run(async () => {
      const body = { roomType: 'group', name: form.name.trim(), ...recipients(form.selected) }
      const { roomId } = this.submission(form, body)
      const { room } = await this.core.request<{room: Room}>('rooms.create', { roomId, ...body })
      if (this.group === form) this.open(room)
    })
  }
  async run(action: () => Promise<void>) {
    if (this.busy) return
    const epoch = this.ownerEpoch
    this.busy = true
    this.error = ''
    this.draw()
    try { await action() }
    catch (error) { if (epoch === this.ownerEpoch) this.core.ui.toast(problem(error), 'error') }
    finally { if (epoch === this.ownerEpoch) { this.busy = false; this.draw() } }
  }
  private triggerList(roomId: string, status: 'pending_approval' | 'expired') {
    if (!this.core.session.supports('botTriggers')) return Promise.resolve([])
    return collect<BotTriggerRecord>(async cursor => {
      const page = await this.core.request<BotTriggerPage>('rooms.botTriggers', { roomId, status, cursor })
      return { items: page.triggers, next: page.nextCursor }
    })
  }
  setPresence(presence: RoomPresence | undefined) {
    this.presenceVersion++
    this.presence = presence
    this.draw()
  }
  async sync(older = false) {
    const room = this.active
    if (!room) return
    const roomId = room.id, version = ++this.viewVersion, presenceVersion = this.presenceVersion
    const valid = () => this.viewVersion === version
    const prior = this.pages.get(roomId)
    this.loading = true
    this.messagesChanged = false
    this.error = ''
    this.draw()
    try {
      const messages = async () => {
        // Re-read the visible interval on invalidation: even an old card can change
        // without advancing lastSeq. Read forward from its predecessor to catch up.
        let rows: RoomMessage[], hasMore: boolean
        if (!older && prior?.messages.length) {
          rows = []
          hasMore = prior.hasMore
          let afterSeq = prior.messages[0]!.seq - 1
          for (;;) {
            const page = await this.core.request<RoomMessagePage>('rooms.messages', { roomId, limit: 40, afterSeq })
            if (!valid()) return
            rows.push(...page.messages)
            if (!page.hasMore) break
            const next = page.messages.at(-1)?.seq
            if (!next || next <= afterSeq) throw new Error(t('消息分页未前进'))
            afterSeq = next
          }
        } else {
          const beforeSeq = older ? prior?.messages[0]?.seq : undefined
          const page = await this.core.request<RoomMessagePage>('rooms.messages', { roomId, limit: 40, beforeSeq })
          if (!valid()) return
          rows = [...page.messages, ...(older ? prior?.messages ?? [] : [])]
          hasMore = page.hasMore
        }
        let root = rows.find(m => m.id === room.rootCardId)
        if (room.rootCardId && !root) {
          // Root cards live at the start of the thread. Read the opening page even
          // when the latest page is far away, without materializing the gap.
          let afterSeq = prior?.root ? prior.root.seq - 1 : 0
          do {
            const page = await this.core.request<RoomMessagePage>('rooms.messages', { roomId, afterSeq, limit: 8 })
            if (!valid()) return
            root = page.messages.find(m => m.id === room.rootCardId)
            const next = page.messages.at(-1)?.seq
            if (root || !page.hasMore || !next || next <= afterSeq) break
            afterSeq = next
          } while (!root)
        }
        this.pages.set(roomId, { messages: rows, root, hasMore, revision: room.revision })
        this.confirm()
        this.draw()
      }
      const result = await Promise.allSettled([messages(),
        this.core.request<RoomPresence>('rooms.presence', { roomId }).then(value => {
          if (valid() && this.presenceVersion === presenceVersion) this.presence = value
        }),
        Promise.all([this.triggerList(roomId, 'pending_approval'), this.triggerList(roomId, 'expired')]).then(pages => {
          if (valid()) this.triggers = pages.flat().filter(t => t.roomId === roomId && t.owner === this.core.s.username)
        })])
      if (!valid()) return
      for (const item of result) if (item.status === 'rejected') throw item.reason
    } catch (error) {
      if (valid()) {
        this.error = problem(error)
        if (/not_found/.test(this.error)) {
          this.evict(roomId)
          this.list = this.list.filter(r => r.id !== roomId)
          this.draw()
          void this.refresh()
        }
      }
    } finally {
      if (valid()) {
        this.loading = false
        this.draw()
        if (this.messagesChanged || (!this.error && this.active && this.active.revision > room.revision)) void this.sync()
      }
    }
  }
  confirm() {
    const room = this.active, s = this.core.s
    const seq = room && this.pages.get(room.id)?.messages.at(-1)?.seq
    if (!room || !seq || room.dissolvedAt || this.drawer || s.tab !== 'chat' || s.editor || s.assign ||
        !this.core.session.isVisible || seq <= room.myReadSeq) return
    const key = this.core.key(room.id) + ':' + seq
    if (this.reading === key) return
    this.reading = key
    void this.core.request<{myReadSeq:number}>('rooms.markRead', { roomId: room.id, upToSeq: seq }).then(answer => {
      if (this.reading !== key || !this.active) return
      this.active.myReadSeq = Math.max(this.active.myReadSeq, answer.myReadSeq)
      void this.refresh()
    }).catch(() => { if (this.reading === key) this.reading = '' })
  }
  changed(roomId: string) {
    if (this.activeRoomId !== roomId) this.pages.delete(roomId)
    else if (this.loading) this.messagesChanged = true
    else void this.sync()
  }
  async manage(name: 'rename' | 'addMembers' | 'removeMember' | 'addBot' | 'removeBot' | 'setBotConfig' | 'convertToGroup', input: object = {}) {
    const roomId = this.activeRoomId, epoch = this.ownerEpoch
    const { room } = await this.core.request<{room: Room}>('rooms.' + name, { roomId, ...input })
    if (epoch !== this.ownerEpoch || !this.list.some(r => r.id === roomId)) return
    this.upsert(room)
    this.draw()
  }
  async leave(action: 'leave' | 'dissolve') {
    const roomId = this.activeRoomId, epoch = this.ownerEpoch
    await this.core.request('rooms.' + action, { roomId })
    if (epoch !== this.ownerEpoch) return
    if (action === 'leave') {
      this.evict(roomId)
      this.list = this.list.filter(room => room.id !== roomId)
    } else this.close()
    await this.refresh()
  }
  async trigger(trigger: BotTriggerRecord, approve: boolean) {
    if (!this.core.session.supports('botTriggers')) return
    const roomId = this.activeRoomId
    await this.run(async () => {
      await this.core.request(approve ? 'rooms.botApprove' : 'rooms.botReject', { roomId, triggerId: trigger.id })
      if (roomId === this.activeRoomId) await this.sync()
    })
  }
  draft(id: string) {
    let draft = this.drafts.get(id)
    if (!draft) { draft = mentionDraft(); this.drafts.set(id, draft) }
    return draft
  }
  private sourceCard(roomId: string, id?: string) {
    if (!id) return
    const page = this.pages.get(roomId)
    const source = page?.root?.id === id ? page.root : page?.messages.find(message => message.id === id)
    return source?.type === 'card' ? source : undefined
  }
  private async handleReply(roomId: string, id?: string) {
    const source = this.sourceCard(roomId, id)
    if (!source || source.from === this.core.s.username || source.cardState.myHandled) return
    const epoch = this.ownerEpoch
    try { await this.changeCard(source, 'cardMarkHandled', true) }
    catch (error) {
      if (epoch === this.ownerEpoch) this.core.ui.toast(t('回复已发送，原卡未标为已处理：') + problem(error), 'error')
    }
  }
  async sendText() {
    const room = this.active
    if (this.busy || !room || room.dissolvedAt) return
    const owner = this.core.s.username, draft = this.draft(room.id), key = roomThread(room.id)
    const attachments = this.core.chat.attachments
    if ((!draft.text.trim() && !attachments.selection(key)) || attachments.preparing(key)) return
    const locked = this.core.key(key)
    this.core.s.sending[locked] = true
    try { await this.run(async () => {
      const body = { roomId: room.id, text: draft.text.trim(), mentions: mentionsOf(draft), replyTo: draft.replyTo }
      const { id } = this.submission(draft, body, key)
      const selection = attachments.selection(key)
      const files = selection && await attachments.stage(owner, key, selection)
      await this.core.request('rooms.send', { ...body, id, files }, 60000)
      if (this.drafts.get(room.id) !== draft) return
      this.drafts.delete(room.id)
      attachments.consume(key, selection)
      await this.handleReply(room.id, body.replyTo)
      if (this.activeRoomId === room.id) await this.sync()
      void this.refresh()
    }) } finally { delete this.core.s.sending[locked]; this.draw() }
  }
  async cardAction(message: RoomMessage, action: 'cardClose' | 'cardReopen' | 'cardMarkHandled', handled?: boolean) {
    await this.run(async () => { await this.changeCard(message, action, handled); await this.refresh() })
  }
  private async changeCard(message: RoomMessage, action: 'cardClose' | 'cardReopen' | 'cardMarkHandled', handled?: boolean) {
    const epoch = this.ownerEpoch
    const data = await this.core.request<{message: RoomMessage}>('rooms.' + action, { roomId: message.roomId, cardId: message.id, handled })
    if (epoch !== this.ownerEpoch) return
    const page = this.pages.get(message.roomId)
    if (page) {
      page.messages = page.messages.map(m => m.id === message.id ? data.message : m)
      if (page.root?.id === message.id) page.root = data.message
    }
  }
  startCard(roomId?: string, initialBot?: Participant) {
    const entryBotId = initialBot?.target.id
    const replyTo = roomId ? this.draft(roomId).replyTo : undefined
    const saved = this.savedEditors.get(this.editorKey({ roomId, entryBotId, replyTo }))
    if (saved?.room) {
      const people = saved.room.people
      if (initialBot && !people.selected.some(item => item.target.id === entryBotId)) people.selected.push(initialBot)
      this.core.update(s => { s.editor = saved })
      return
    }
    const source = roomId && this.sourceCard(roomId, replyTo)
    this.core.review.startCard(roomId ? roomThread(roomId) : '', {
      card: { kind: source ? 'info' : 'todo', title: source ? 'Re: ' + source.card.title : '', content: '', tags: [] }
    })
    this.core.review.updateEditor({ dirty: false, room: { roomId, replyTo, entryBotId, draftId: crypto.randomUUID(),
      people: peopleForm(initialBot), body: mentionDraft(), assignees: 'all' } })
  }
  get directCardDraft() {
    const editor = this.savedEditors.get('')
    const selection = editor?.room?.people.selected
    if (!editor || selection?.length !== 1 || selection[0]?.target.kind !== 'human') return
    return { peer: selection[0].target.username, title: editor.card.title || t('卡片') }
  }
  keepCard(save: boolean) {
    const editor = this.core.s.editor
    if (!editor?.room) return
    const key = this.editorKey(editor.room)
    if (save) this.savedEditors.set(key, { ...editor, leaving: false, nextTab: undefined })
    else {
      this.savedEditors.delete(key)
      this.core.chat.attachments.consume(this.fileKey(editor.room))
    }
    this.core.review.closeEditor()
  }
  private editorKey({ roomId, entryBotId, replyTo }: Pick<RoomEditor, 'roomId' | 'entryBotId' | 'replyTo'>) {
    return replyTo ? JSON.stringify([roomId, replyTo]) : roomId ?? entryBotId ?? ''
  }
  fileKey(form: RoomEditor) { return roomThread(form.roomId ?? form.draftId) + ':card:' + form.draftId }
  async sendCard() {
    const editor = this.core.s.editor, form = editor?.room
    if (!editor || !form || editor.busy) return
    const card = this.core.review.editorCard(editor)
    const { usernames, bots } = recipients(form.people.selected)
    const dm = !form.roomId && usernames.length === 1 && !bots.length
    const attachments = this.core.chat.attachments, key = this.fileKey(form)
    if (!card.title || !card.content || (!form.roomId && !form.people.selected.length) ||
        (!dm && !form.assignees.length) || (!this.enabled && !dm) || attachments.preparing(key)) return
    const locked = this.core.key(key)
    this.core.s.sending[locked] = true
    this.core.review.updateEditor({ busy: true, error: '' })
    try {
      const body = { card, replyTo: form.replyTo, assignees: form.assignees, mentions: mentionsOf(form.body) }
      const attempt = this.submission(form, { ...body, usernames, bots, roomId: form.roomId }, key)
      const selection = attachments.selection(key)
      const files = selection && await attachments.stage(this.core.s.username, key, selection)
      if (this.core.s.editor?.room !== form) return
      const input: RoomCardInput = { id: attempt.id, ...body, files }
      let room: Room | undefined
      if (dm) {
        const to = usernames[0]!
        if (files && selection) {
          await this.core.request('message.send', { to, text: '《' + card.title + t('》的附件'), id: selection.id, files })
          if (this.core.s.editor?.room !== form) return
          attachments.consume(key, selection)
        }
        await this.core.chat.sendCard(to, card, attempt.id)
      }
      else if (form.roomId) {
        await this.core.request('rooms.sendCard', { roomId: form.roomId, ...input }, 60000)
        if (this.core.s.editor?.room !== form) return
        const draft = this.draft(form.roomId)
        if (draft.replyTo === form.replyTo) delete draft.replyTo
        await this.handleReply(form.roomId, form.replyTo)
      }
      else ({ room } = await this.core.request<{room: Room}>('rooms.create', { roomId: attempt.roomId, roomType: 'thread', usernames, bots, rootCard: input }, 120000))
      if (this.core.s.editor?.room !== form) return
      attachments.consume(key, selection)
      this.savedEditors.delete(this.editorKey(form))
      this.core.review.closeEditor()
      if (room) this.open(room)
      else if (dm) this.core.chat.open(usernames[0]!)
      else await this.sync()
      void this.refresh()
    } catch (error) {
      if (this.core.s.editor?.room === form) this.core.review.updateEditor({ busy: false, error: problem(error) })
    } finally { delete this.core.s.sending[locked]; this.draw() }
  }
  async forward(room: Room, card: SharedCard, id: string) {
    await this.core.request('rooms.sendCard', { roomId: room.id, id, card, assignees: 'all' }, 60000)
    if (this.activeRoomId === room.id) await this.sync()
    void this.refresh()
  }
}
