import type { OrcaWorkerApi } from 'orca/worker'
import { HANDOFF_CARD_LIMIT } from './card-text'
import { roomBotReplyId } from './idempotency'
import type { BotHostBridge } from './host/types'
import { handoffUpdate } from './card-status'
import { BOT_TRIGGER_RENEW_MS, BOT_TRIGGER_TTL_MS, type BotMember, type BotTriggerQuery, type BotTriggerPage, type BotTriggerRecord,
  type OrcaHandoff, type OrcaTree, type Room, type RoomMessage, type PresenceBot } from './protocol'
import { botKey, encodedKey, type RoomService } from './rooms'

type Lease = { roomId: string; triggerId: string; deviceId: string; leaseToken: string; replyId: string }
type Claim = { granted: false; trigger: BotTriggerRecord } | { granted: true; leaseToken: string; replyId?: string; trigger: BotTriggerRecord }

export function availableBots(tree: OrcaTree, deviceId: string): PresenceBot[] {
  return tree.bots.filter(bot => bot.host.kind === 'local' || !tree.unreachable.includes(bot.host.environment)).map(bot => ({
    name: bot.name, agent: bot.agent,
    hostKey: bot.host.kind === 'local' ? 'local:' + encodedKey(deviceId) : 'remote:' + encodedKey(bot.host.environment)
  }))
}

export function reachable(bot: BotMember, bots: PresenceBot[]) {
  return bots.some(b => b.agent === bot.agent && b.hostKey + ':' + encodedKey(b.name) === botKey(bot))
}

function body(message: RoomMessage) {
  return message.type === 'card' ? [message.card.title, message.card.content, ...message.card.tags].join('\n') : message.text
}

export function roomContext(room: Room, bot: BotMember, parent: RoomMessage, history: RoomMessage[], files: string[]) {
  const intro = `你是群《${room.name}》的成员 @${bot.botName}。请用 orca orchestration reply --id <本消息 id> 回复完整结论，Podpost 会将回复发回群里。不要再 @ 其他 Bot。`
  const trigger = ['本次触发', parent.from, body(parent), ...files].join('\n')
  const members = room.members.map(m => m.kind === 'human' ? `${m.username}(${m.role})` : `${m.botName}(Bot, ${m.owner})`).join('、')
  let context = [intro, trigger, '成员 ' + members].join('\n').slice(0, HANDOFF_CARD_LIMIT)
  const lines: string[] = []
  for (const m of history.filter(m => m.type !== 'system' && m.id !== parent.id).slice(-10).reverse()) {
    const row = new Date(m.at).toISOString() + ' ' + (m.senderBotId ?? m.from) + ' ' + body(m).slice(0, 500)
    if (context.length + lines.join('\n').length + row.length + 2 > HANDOFF_CARD_LIMIT) break
    lines.unshift(row)
  }
  if (lines.length) context += '\n' + lines.join('\n')
  return context
}

export class BotRouter {
  private readonly active = new Set<string>()
  private readonly reminded = new Set<string>()
  private readonly renewing = new Map<string, ReturnType<typeof setInterval>>()
  private stopped = false
  constructor(private readonly rooms: RoomService, private readonly bridge: BotHostBridge,
    private readonly storage: OrcaWorkerApi['storage'], private readonly device: () => Promise<string>,
    private readonly notify: (title: string, body: string) => Promise<void>, private readonly log: (line: string) => void,
    private readonly changed: (roomId: string) => void) {}

  private key(id: string) { return 'room-bot-lease:' + this.rooms.owner + ':' + id }

  async presence(tree?: OrcaTree) { return availableBots(tree ?? await this.bridge.tree(), await this.device()) }

  private async scan(query: BotTriggerQuery, triggerId?: string) {
    let cursor: string | null = null
    do {
      const page: BotTriggerPage = await this.rooms.call('bot_trigger_list', { ...query, cursor: cursor ?? undefined })
      for (const record of page.triggers) {
        if (triggerId && triggerId !== record.id) continue
        await this.route(record).catch(error => this.log('Bot 调度失败 ' + String(error)))
        if (triggerId) return true
      }
      cursor = page.nextCursor
    } while (cursor)
    return false
  }

  async catchUpPending(roomId?: string, triggerId?: string) {
    if (triggerId) {
      await this.scan({ roomId }, triggerId)
      return
    }
    for (const status of ['pending', 'pending_approval', 'expired'] as const) await this.scan({ roomId, status })
    // Only this device can resume a saved lease. Avoid scanning every completed
    // trigger in every room on each reconnect and polling pass.
    const prefix = this.key('')
    for (const key of await this.storage.keys()) {
      if (!key.startsWith(prefix)) continue
      const id = key.slice(prefix.length)
      if (this.active.has(id) || this.renewing.has(id)) continue
      const lease = await this.readLease(id)
      if (!lease || (roomId && roomId !== lease.roomId)) continue
      try {
        if (!await this.scan({ roomId: lease.roomId }, id)) await this.forget(id)
      } catch (error) {
        if ((error as {code?: string}).code !== 'not_found') throw error
        await this.forget(id)
      }
    }
  }

  async decide(roomId: string, triggerId: string, approve: boolean) {
    const result = await this.rooms.call<{trigger: BotTriggerRecord}>(approve ? 'bot_trigger_approve' : 'bot_trigger_reject', { roomId, triggerId })
    this.changed(roomId)
    if (approve) await this.route(result.trigger).catch(error => this.log('Bot 已批准，将在设备可用时重试：' + String(error)))
    return result
  }

  private async route(t: BotTriggerRecord) {
    if (this.stopped || t.owner !== this.rooms.owner || this.active.has(t.id)) return
    this.active.add(t.id)
    try {
      if (t.status === 'pending_approval' || t.status === 'expired') {
        const key = t.id + ':' + t.status
        if (!this.reminded.has(key)) {
          this.reminded.add(key)
          this.changed(t.roomId)
          await this.notify(t.status === 'expired' ? 'Bot 触发已超时，可手动补跑' : 'Bot 触发待放行', t.requestedBy + ' 提及了你的 Bot')
        }
      } else if ((t.status === 'running' || (t.status === 'done' && t.replyMessageId)) && t.claimedByDevice === await this.device()) {
        const lease = await this.readLease(t.id)
        if (!lease || (t.status === 'running' && this.renewing.has(t.id))) return
        if (t.replyMessageId) {
          // The server may already have finalized the posted reply while this device was offline.
          const { message } = await this.rooms.message(t.roomId, t.messageId)
          if (message.type === 'card') await this.returnedCard(t.roomId, t.messageId, { botId: t.botId, state: 'returned' })
          await this.finish(lease, { status: 'done', replyMessageId: t.replyMessageId })
        } else if ((await this.bridge.handoffs()).some(h => h.botTriggerId === t.id)) {
          await this.renew(lease)
        }
        // No stored Orca ref: start may have landed. Leave the lease to expire. Never submit again.
      } else if (t.status === 'pending') {
        await this.execute(t)
      } else if (['done', 'failed', 'rejected'].includes(t.status)) {
        if (await this.readLease(t.id)) {
          await this.forget(t.id)
          if (t.status === 'failed' && t.error?.includes('stalled')) {
            await this.notify('Bot 执行超时', '请到 Orca 核对群内任务')
          }
        }
      }
    } finally { this.active.delete(t.id) }
  }

  private readLease(id: string) { return this.storage.get(this.key(id)) as Promise<Lease | null> }

  private async execute(t: BotTriggerRecord) {
    const { roomId, id: triggerId, messageId } = t
    const { room } = await this.rooms.get(roomId)
    const bot = room.members.find((m): m is BotMember => m.kind === 'bot' && m.id === t.botId && m.owner === t.owner)
    if (!bot || room.dissolvedAt || !reachable(bot, await this.presence())) return
    const { message } = await this.rooms.message(roomId, messageId)
    if (message.senderKind !== 'human' || message.triggerDepth !== 0 ||
        !message.mentions?.some(m => m.kind === 'bot' && m.id === bot.id)) return
    const history: RoomMessage[] = []
    let beforeSeq: number | undefined
    do {
      const page = await this.rooms.messages({ roomId, beforeSeq, limit: 12 })
      history.unshift(...page.messages.filter(m => m.type !== 'system' && m.id !== messageId))
      beforeSeq = page.messages[0]?.seq
      if (!page.hasMore || !beforeSeq) break
    } while (history.length < 10)
    const files: string[] = []
    for (const id of message.attachments ?? []) {
      const info = await this.rooms.attachmentInfo(id)
      files.push(`附件 ${info.name} (${info.mime}, ${info.size} B) #${id}`)
    }
    // The server applies the TTL with its own clock, including a fresh window on manual approval.
    const deviceId = await this.device()
    const claimArgs = { roomId, triggerId, deviceId, attemptId: crypto.randomUUID() }
    const claim = await this.rooms.call<Claim>('bot_trigger_claim', claimArgs)
    if (!claim.granted) {
      if (claim.trigger.status === 'expired') {
        this.changed(roomId)
        await this.notify('Bot 触发已超时，可手动补跑', `自动领取窗口为 ${BOT_TRIGGER_TTL_MS / 60000} 分钟`)
      }
      return
    }
    const lease = {
      roomId,
      triggerId,
      deviceId,
      leaseToken: claim.leaseToken,
      replyId: claim.replyId ?? roomBotReplyId(roomId, triggerId)
    }
    await this.storage.set(this.key(triggerId), lease)
    const { started } = await this.rooms.call<{started: boolean}>('bot_trigger_start', this.credentials(lease))
    if (!started) return
    this.watch(lease)
    try {
      const content = roomContext(room, bot, message, history, files)
      const title = (message.card?.title || room.name).slice(0, 120)
      this.rooms.check()
      if (this.bridge.handleBotTrigger) {
        await this.bridge.handleBotTrigger({
          roomId, roomName: room.name, replyToMessageId: messageId, botTriggerId: triggerId, senderBotId: bot.id,
          botName: bot.botName, agent: bot.agent, host: bot.host, title, content,
          ...(message.type === 'card' && { cardId: message.id })
        })
      } else {
        await this.bridge.handoffBot({
          roomId, replyToMessageId: messageId, botTriggerId: triggerId, senderBotId: bot.id,
          threadId: 'room:' + roomId, bot: bot.botName, host: bot.host, mode: 'process', autoSend: true,
          ...(message.type === 'card' && { cardId: message.id }),
          card: { title, content, tags: [] }
        })
      }
    } catch (error) {
      this.stopRenew(triggerId)
      const code = (error as {code?: string}).code
      if (!code || code === 'timeout' || code === 'bad_output') {
        // The external send might have landed. Reconcile its saved ref or let
        // the server settle running at the stall boundary.
        await this.notify('Bot 投递回执未确认', '请到 Orca 核对任务')
        throw error
      }
      if (message.type === 'card') await this.rooms.card('card_status', roomId, message.id, { botId: bot.id, state: 'failed' })
      await this.finish(lease, { status: 'failed', error: String(error) })
      await this.notify('群 Bot 投递失败', '请到 Orca 核对任务')
      throw error
    }
  }

  private credentials({ roomId, triggerId, deviceId, leaseToken }: Lease) { return { roomId, triggerId, deviceId, leaseToken } }

  private watch(lease: Lease) {
    if (this.stopped || this.renewing.has(lease.triggerId)) return
    const timer = setInterval(() => { void this.renew(lease).catch(e => this.log(String(e))) }, BOT_TRIGGER_RENEW_MS)
    ;(timer as {unref?: () => void}).unref?.()
    this.renewing.set(lease.triggerId, timer)
  }

  private async renew(lease: Lease) {
    if (this.stopped) return
    try {
      await this.rooms.call('bot_trigger_renew', this.credentials(lease))
      this.watch(lease)
    } catch (error) {
      if (['lease_lost', 'not_found', 'invalid_state'].includes((error as {code: string}).code)) {
        this.stopRenew(lease.triggerId)
      }
      throw error
    }
  }

  private stopRenew(id: string) {
    clearInterval(this.renewing.get(id))
    this.renewing.delete(id)
  }

  private async finish(lease: Lease, result: {status: 'failed'; error: string} | {status: 'done'; replyMessageId: string}) {
    await this.rooms.call('bot_trigger_finish', { ...this.credentials(lease), ...result })
    await this.forget(lease.triggerId)
    this.changed(lease.roomId)
  }

  private async forget(id: string) {
    this.stopRenew(id)
    await this.storage.delete(this.key(id))
  }

  async deliver(owner: string, h: OrcaHandoff) {
    if (owner !== this.rooms.owner || !h.botTriggerId || !h.roomId) throw new Error('群执行记录与账号不符')
    const lease = await this.readLease(h.botTriggerId)
    if (!lease) return // An authoritative terminal state already removed the lease.
    try {
      await this.deliverResult(lease, h)
    } catch (error) {
      const code = (error as {code?: string}).code
      if (!code || !['not_found', 'lease_lost', 'room_dissolved', 'forbidden'].includes(code)) throw error
      await this.forget(lease.triggerId)
      await this.notify('群 Bot 执行授权已结束', '请到 Orca 核对任务结果')
    }
  }

  private async deliverResult(lease: Lease, h: OrcaHandoff) {
    const { roomId } = lease
    if (h.state !== 'done' || !h.result) {
      if (h.cardId) await this.rooms.card('card_status', roomId, h.cardId, { ...handoffUpdate(h, false), botId: h.senderBotId })
      await this.finish(lease, { status: 'failed', error: h.error || 'Bot 未返回结果' })
      if (h.state === 'stalled') await this.notify('Bot 执行超时', '请到 Orca 核对群内任务')
      return
    }
    const { message } = await this.rooms.sendMessage(roomId, {
      ...this.credentials(lease), id: lease.replyId, type: 'text', text: h.result, replyTo: h.replyToMessageId,
      senderKind: 'bot', senderBotId: h.senderBotId, mentions: []
    })
    if (message.replyTo && message.replyTo === h.cardId) {
      await this.returnedCard(roomId, message.replyTo, { ...handoffUpdate(h, true), botId: h.senderBotId })
    }
    await this.finish(lease, { status: 'done', replyMessageId: message.id })
  }

  private async returnedCard(roomId: string, cardId: string, status: Record<string, unknown>) {
    const { message } = await this.rooms.card('card_status', roomId, cardId, status)
    if (message.type === 'card' && message.from !== this.rooms.owner && !message.cardState.myHandled) {
      await this.rooms.handled(roomId, cardId, true)
        .catch(error => this.log(`标记已回信的群卡片 ${cardId} 失败: ${String(error)}`))
    }
  }

  stop() {
    this.stopped = true
    for (const id of this.renewing.keys()) this.stopRenew(id)
  }
}
