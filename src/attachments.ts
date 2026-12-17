// Private, durable outbox for binary data. Every path component comes from a validated ID.
import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ChatMessage } from './protocol'
import type { LiteClient } from './lite-client'
import { FILE_LIMIT, NETWORK_PART, PANEL_PART, references, validId, validSpec, type AttachmentInfo, type AttachmentSpec } from './attachment-types'

type FileMessage = Pick<ChatMessage, 'from' | 'id' | 'attachments'> & (
  { to: string; roomId?: never } | { roomId: string; to?: never }
)
type Entry = { message: ChatMessage; files: AttachmentSpec[] }
const missing = (error: unknown) => (error as { code?: string })?.code === 'ENOENT'

export class Attachments {
  constructor(private readonly root = join(homedir(), '.podpost', 'outbox')) {}

  private dir(owner: string) {
    if (!/^[a-z0-9_-]{3,32}$/.test(owner)) throw new Error('附件账号无效')
    return join(this.root, owner)
  }

  async stage(owner: string, input: { id: string; part: number; data: string }) {
    const { id, part, data } = input
    if (!validId(id) || !Number.isInteger(part) || part < 0 || part >= FILE_LIMIT / PANEL_PART ||
        typeof data !== 'string' || data.length > 4 * Math.ceil(PANEL_PART / 3)) throw new Error('附件分片无效')
    const bytes = Buffer.from(data, 'base64')
    if (!bytes.length || bytes.length > PANEL_PART || bytes.toString('base64') !== data) throw new Error('附件分片无效')
    const dir = join(this.dir(owner), id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, String(part))
    const temporary = path + '.' + randomUUID()
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
      try { await link(temporary, path) }
      catch (error) {
        if ((error as {code?: string}).code !== 'EEXIST' || !(await readFile(path)).equals(bytes)) throw error
      }
    } finally { await rm(temporary, { force: true }) }
    return { ok: true as const }
  }

  async prepare(message: ChatMessage, files: AttachmentSpec[]) {
    this.validate(message.id, files)
    const root = this.dir(message.from)
    await mkdir(root, { recursive: true, mode: 0o700 })
    const path = join(root, message.id + '.json')
    const tmp = path + '.' + randomUUID()
    await writeFile(tmp, JSON.stringify({ message, files }), { mode: 0o600 })
    await rename(tmp, path)
  }

  private async entry(owner: string, id: string): Promise<Entry> {
    if (!validId(id)) throw new Error('附件消息无效')
    return JSON.parse(await readFile(join(this.dir(owner), id + '.json'), 'utf8'))
  }

  async pending(owner: string): Promise<ChatMessage[]> {
    const root = this.dir(owner)
    const names: string[] = await readdir(root).catch(error => { if (missing(error)) return []; throw error })
    const pending: ChatMessage[] = []
    const kept = new Set<string>()
    for (const name of names.filter(n => n.endsWith('.json') && validId(n.slice(0, -5)))) {
      const { message, files } = await this.entry(owner, name.slice(0, -5))
      if (message.from === owner) {
        pending.push(message)
        files.forEach(f => kept.add(f.id))
      }
    }
    for (const name of names.filter(n => validId(n) && !kept.has(n))) {
      const dir = join(root, name)
      if ((await stat(dir)).mtimeMs < Date.now() - 86400000) await rm(dir, { recursive: true, force: true })
    }
    return pending
  }

  private validate(id: string, files: AttachmentSpec[]) {
    if (!validId(id) || !references(files.map(f => f.id)) || !files.every(validSpec) ||
        files.reduce((sum, f) => sum + f.size, 0) > FILE_LIMIT) throw new Error('附件无效或超过上限')
  }

  async upload(message: FileMessage, client: LiteClient, current: () => boolean, progress: (percent: number) => void, staged?: AttachmentSpec[]) {
    const files = staged ?? (await this.entry(message.from, message.id)).files
    this.validate(message.id, files)
    const total = files.reduce((count, file) => count + file.size, 0)
    let uploaded = 0
    const ids: string[] = []
    for (const file of files) {
      const binding = message.roomId ? { roomId: message.roomId, messageId: message.id } : undefined
      if (!current()) throw new Error('账号已切换')
      for (let offset = 0; offset < file.size; offset += NETWORK_PART) {
        const buffers: Buffer[] = []
        for (let pos = offset; pos < Math.min(offset + NETWORK_PART, file.size); pos += PANEL_PART) {
          const bytes = await readFile(join(this.dir(message.from), file.id, String(pos / PANEL_PART)))
          if (bytes.length !== Math.min(PANEL_PART, file.size - pos)) throw new Error('本机分片不完整')
          buffers.push(bytes)
        }
        if (!current()) throw new Error('账号已切换')
        try { await client.uploadPart(file.id, offset / NETWORK_PART, Buffer.concat(buffers)) }
        catch (error) {
          if ((error as { code?: string }).code !== 'already_committed') throw error
          uploaded += file.size - offset
          break
        }
        uploaded += buffers.reduce((bytes, part) => bytes + part.length, 0)
        progress(Math.min(99, Math.floor(100 * uploaded / total)))
      }
      if (!current()) throw new Error('账号已切换')
      ids.push((await client.commitAttachment(file, binding)).id)
      progress(Math.floor(100 * uploaded / total))
    }
    return ids
  }

  async read(client: LiteClient, message: FileMessage, id: string, part?: number) {
    if (!validId(id) || !message.attachments?.includes(id)) throw new Error('附件不可用')
    const meta = await client.attachmentInfo(id)
    if (!Number.isSafeInteger(meta.size) || meta.size <= 0 || meta.size > FILE_LIMIT) throw new Error('附件大小无效')
    if (part !== undefined) {
      if (!Number.isInteger(part) || part < 0 || part * NETWORK_PART >= meta.size) throw new Error('分片无效')
      const bytes = await client.attachmentPart(id, part, !message.roomId)
      if (bytes.length !== Math.min(NETWORK_PART, meta.size - part * NETWORK_PART)) throw new Error('附件分片长度无效')
      return { data: bytes.toString('base64') }
    }
    const info: AttachmentInfo = { ...meta, sender: message.from, recipient: message.to ?? '', message: message.id,
      thumb: '', hash: await client.attachmentHash(id, meta.size) }
    if (!validSpec({ ...info, id })) throw new Error('附件元数据无效')
    return { info }
  }

  async clear(message: FileMessage) {
    const root = this.dir(message.from)
    for (const id of message.attachments ?? []) {
      if (validId(id)) await rm(join(root, id), { recursive: true, force: true })
    }
    if (!message.roomId) await rm(join(root, message.id + '.json'), { force: true })
  }

}
