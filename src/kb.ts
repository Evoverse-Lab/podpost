import type { JsonValue } from 'orca/worker'
import type { KbMemory, KbPage, SharedCard } from './protocol'
import type { HindsightClient, HindsightDocument, HindsightService, RetainItem } from './hindsight'
import type { RoomService } from './rooms'
import { asTrimmedString, codedError } from './util'

const rawText = (value: unknown) => typeof value === 'string' ? value : undefined
const normalizeTags = (value: unknown): string[] =>
  Array.isArray(value) ? [...new Set(value.filter((tag): tag is string => typeof tag === 'string' && !!tag))] : []

function timestamp(value: unknown): number | undefined {
  const at = typeof value === 'number' ? value : typeof value === 'string' && value ? Date.parse(value) : NaN
  if (!Number.isFinite(at) || at < 0) return
  return at
}

function title(id: string, body: string, metadata?: unknown) {
  const explicit = asTrimmedString((metadata as {title?: unknown} | null)?.title)
  const line = body.split(/\r?\n/).find(line => line.trim())?.trim() ?? ''
  const heading = /^#{1,6}\s+(.+?)(?:\s+#+)?$/.exec(line)?.[1]
  return explicit || heading || id
}

function preview(body: string) { return body.replace(/\s+/g, ' ').trim().slice(0, 160) }

function project(row: HindsightDocument, bank: string, full = false): KbMemory | null {
  if (!row || typeof row !== 'object') return null
  const id = asTrimmedString(row.id) || asTrimmedString((row as {document_id?: unknown}).document_id)
  if (!id) return null
  const body = (full ? rawText(row.original_text) ?? rawText(row.content) : rawText(row.content) ?? rawText(row.original_text)) ?? ''
  const updatedAt = timestamp(row.updated_at)
  const data: KbMemory = { id, bank, title: title(id, body, row.document_metadata), snippet: preview(body),
    tags: normalizeTags(row.tags), at: timestamp(row.created_at) ?? updatedAt ?? 0 }
  if (full) {
    data.content = body
    if (updatedAt !== undefined) data.updatedAt = updatedAt
    if (row.document_metadata && typeof row.document_metadata === 'object' && !Array.isArray(row.document_metadata)) {
      data.documentMetadata = row.document_metadata as Record<string, JsonValue>
    }
    if (typeof row.memory_unit_count === 'number' && Number.isSafeInteger(row.memory_unit_count) && row.memory_unit_count >= 0) {
      data.memoryUnitCount = row.memory_unit_count
    }
  }
  return data
}

function day(value: string | undefined, end = false) {
  if (!value) return undefined
  const at = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value + 'T00:00:00.000Z') : NaN
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== value) {
    throw codedError('invalid_params', '请输入有效的知识库日期')
  }
  return at + (end ? 86_400_000 - 1 : 0)
}

function chips(items: KbMemory[]) {
  const counts = new Map<string, number>()
  for (const item of items) for (const tag of item.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1)
  return [...counts].sort(([a, countA], [b, countB]) => countB - countA || a.localeCompare(b)).map(([tag, count]) => ({tag, count}))
}

export class KbService {
  constructor(private readonly hindsight: HindsightService) {}

  private async bank(client: HindsightClient, selected?: string) {
    if (selected?.trim()) return selected.trim()
    const banks = await client.banks()
    if (banks.some(bank => bank.id === 'default')) return 'default'
    if (banks.length <= 1) return banks[0]?.id
    throw codedError('invalid_params', '请选择 Hindsight 记忆库')
  }

  banks() { return this.hindsight.use(async client => ({ banks: await client.banks() })) }

  search(input: { query: string; bank?: string }): Promise<{ items: KbMemory[] }> {
    const query = asTrimmedString(input.query)
    if (!query) throw codedError('invalid_params', '请输入搜索关键词')
    return this.hindsight.use(async client => {
      const bank = await this.bank(client, input.bank)
      if (!bank) return { items: [] }
      const rows = await client.recall(bank, { query })
      const seen = new Set<string>()
      const items: KbMemory[] = []
      for (const row of rows) {
        const documentId = asTrimmedString(row.document_id)
        const id = documentId || asTrimmedString(row.id)
        const key = JSON.stringify([!!documentId, id])
        if (!id || seen.has(key)) continue
        seen.add(key)
        const body = rawText(row.text) ?? rawText(row.content) ?? ''
        items.push({ id, bank, title: title(id, body, row.document_metadata),
          snippet: preview(body), tags: normalizeTags(row.tags), at: timestamp(row.created_at) ?? timestamp(row.updated_at) ?? 0,
          ...(!documentId && { hasDocument: false as const }) })
      }
      return { items }
    })
  }

  page(input: { bank?: string; tags?: string[]; start?: string; end?: string; offset?: number; limit?: number }): Promise<KbPage> {
    const offset = input.offset ?? 0
    const limit = input.limit ?? 20
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw codedError('invalid_params', '无效的知识库分页参数')
    }
    const tags = normalizeTags(input.tags), start = day(input.start), end = day(input.end, true)
    if (start !== undefined && end !== undefined && start > end) throw codedError('invalid_params', '知识库日期范围无效')
    return this.hindsight.use(async client => {
      const bank = await this.bank(client, input.bank)
      if (!bank) return { items: [], total: 0, hasMore: false, tags: [] }
      if (!tags.length && start === undefined && end === undefined) {
        const page = await client.documents(bank, limit, offset)
        const items = page.items.flatMap(row => project(row, bank) ?? [])
        return { items, total: page.total, hasMore: page.items.length > 0 && offset + page.items.length < page.total, tags: chips(items) }
      }
      const matches = (item: KbMemory) => tags.every(tag => item.tags.includes(tag)) &&
        (start === undefined || item.at >= start) && (end === undefined || item.at > 0 && item.at <= end)
      const items: KbMemory[] = []
      let rawOffset = 0, visible = 0
      let sample: KbMemory[] = []
      while (true) {
        const page = await client.documents(bank, 100, rawOffset)
        const rows = page.items.flatMap(row => project(row, bank) ?? [])
        if (!rawOffset) sample = rows
        for (const item of rows) {
          if (!matches(item) || visible++ < offset) continue
          if (items.length === limit) return { items, total: null, hasMore: true, tags: chips(sample) }
          items.push(item)
        }
        rawOffset += page.items.length
        if (!page.items.length || rawOffset >= page.total) return { items, total: visible, hasMore: false, tags: chips(sample) }
      }
    })
  }

  get(input: { bank: string; id: string }) {
    const bank = asTrimmedString(input.bank), id = asTrimmedString(input.id)
    if (!bank || !id) throw codedError('invalid_params', '缺少记忆库或文档 ID')
    return this.hindsight.use(async client => {
      const row = await client.document(bank, id)
      return { memory: row ? project(row, bank, true) : null }
    })
  }

  private archive(bank: string, item: (client: HindsightClient) => Promise<RetainItem> | RetainItem) {
    const id = asTrimmedString(bank)
    if (!id) throw codedError('invalid_params', '请选择归档记忆库')
    return this.hindsight.use(async client => {
      await client.retain(id, await item(client))
      return { ok: true as const }
    })
  }

  private cardItem(id: string, card: SharedCard, metadata: Record<string, string>): RetainItem {
    return { document_id: id, context: card.title, content: '# ' + card.title + '\n\n' + card.content,
      metadata: { title: card.title, ...metadata }, tags: card.tags }
  }

  archiveCard(bank: string, id: string, card: SharedCard, metadata: Record<string, string>) {
    return this.archive(bank, () => this.cardItem(id, card, metadata))
  }

  archiveRoomCard(rooms: RoomService, { roomId, cardId, bank }: { roomId: string; cardId: string; bank: string }) {
    return this.archive(bank, async () => {
      const { message } = await rooms.message(roomId, cardId)
      if (!message.card) throw codedError('invalid_params', '仅卡片可以归档')
      rooms.check()
      return this.cardItem('podpost:room:' + roomId + ':card:' + cardId, message.card, { roomId, cardId })
    })
  }

  archiveThread(rooms: RoomService, { roomId, bank }: { roomId: string; bank: string }) {
    return this.archive(bank, async () => {
      const { room } = await rooms.get(roomId)
      if (room.roomType !== 'thread') throw codedError('invalid_params', '仅卡片线程可以归档')
      const chunks = ['# ' + room.name]
      let afterSeq = 0
      while (afterSeq < room.lastSeq) {
        const { messages } = await rooms.messages({ roomId, afterSeq })
        const snapshot = messages.filter(message => message.seq <= room.lastSeq)
        if (!snapshot.length || snapshot[0].seq !== afterSeq + 1 ||
            snapshot.some((message, index) => message.seq !== afterSeq + index + 1)) {
          throw codedError('unavailable', '线程历史不完整，请同步后重试')
        }
        for (const message of snapshot) {
          if (message.type === 'system') continue
          const body = message.card ? '### ' + message.card.title + '\n\n' + message.card.content : message.text
          chunks.push('## ' + message.seq + ' · ' + (message.origin?.botName ?? message.from) + '\n\n' + (body ?? ''))
        }
        afterSeq = snapshot[snapshot.length - 1].seq
      }
      rooms.check()
      return { document_id: 'podpost:room:' + roomId + ':thread', context: room.name, content: chunks.join('\n\n'),
        metadata: { title: room.name, roomId }, tags: ['podpost-archive'] }
    })
  }
}
