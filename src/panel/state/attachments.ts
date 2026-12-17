import { t } from '../i18n'
import { FILE_LIMIT, NETWORK_PART, PANEL_PART, validSpec, type AttachmentInfo, type AttachmentSpec } from '../../attachment-types'
import type { ChatMessage, RoomMessage } from '../../protocol'
import type { DeskState } from './core'

export type AttachmentMessage = ChatMessage | RoomMessage

type Draft = { spec: AttachmentSpec; blob: Blob; preview?: string | null }
type Selection = { id: string; items: Draft[] }

function base64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, value => String.fromCharCode(value)).join(''))
}

export async function digest(bytes: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function thumbnail(file: File): Promise<string | null> {
  let bitmap: ImageBitmap
  try { bitmap = await createImageBitmap(file) }
  catch { return null }
  try {
    if (bitmap.width * bitmap.height > 24000000) throw new Error(t('图片超过 2400 万像素'))
    return drawThumbnail(bitmap)
  } finally { bitmap.close() }
}

function drawThumbnail(bitmap: ImageBitmap): string | null {
  try {
    const thumb = document.createElement('canvas')
    const ratio = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height))
    thumb.width = Math.max(1, Math.round(bitmap.width * ratio))
    thumb.height = Math.max(1, Math.round(bitmap.height * ratio))
    const context = thumb.getContext('2d')
    if (!context) return null
    context.fillStyle = '#fff'
    context.fillRect(0, 0, thumb.width, thumb.height)
    context.drawImage(bitmap, 0, 0, thumb.width, thumb.height)
    return thumb.toDataURL('image/jpeg', 0.72)
  } catch { return null }
}

async function prepare(file: File): Promise<Draft> {
  if (!file.size || file.size > FILE_LIMIT) throw new Error(t('文件不能为空，最大 30 MB'))
  const mime = (file.type || 'application/octet-stream').toLowerCase()
  const preview = mime.startsWith('image/') && mime !== 'image/svg+xml' ? await thumbnail(file) : undefined
  const blob = file
  const subtype = mime.split('/')[1]?.split('+')[0]
  const extension = subtype === 'jpeg' ? 'jpg' : subtype === 'octet-stream' ? 'bin' : subtype
  const name = file.name?.trim() ? file.name : t("粘贴-{0}.{1}", Date.now(), extension || 'bin')
  const spec = { id: crypto.randomUUID(), name, size: blob.size, mime, hash: await digest(await blob.arrayBuffer()) }
  if (!validSpec(spec)) throw new Error(t('文件名或文件类型无效'))
  return { spec, blob, preview }
}

export class PanelAttachments {
  private drafts = new Map<string, Selection>()
  private pending = new Map<string, { task: Promise<void>; scope: object }>()
  private manifests = new Map<string, Promise<AttachmentInfo>>()
  private epoch = 0
  readonly staging = new Map<string, number>()

  constructor(private readonly core: DeskState) {}

  clear() {
    this.epoch++
    this.drafts.clear()
    this.pending.clear()
    this.staging.clear()
    this.manifests.clear()
    if (typeof document !== 'undefined') document.querySelectorAll('dialog[data-attachment]').forEach(node => node.remove())
  }

  draftKeys() { return this.drafts.keys() }

  selection(peer: string) { return this.drafts.get(this.core.key(peer)) }

  // An edited retry becomes a different message. Files already uploaded for the
  // previous message are bound to its UUID and must be staged under fresh IDs.
  renewIds(peer: string) {
    const selection = this.selection(peer)
    if (selection) this.drafts.set(this.core.key(peer), {
      id: crypto.randomUUID(),
      items: selection.items.map(file => ({ ...file, spec: { ...file.spec, id: crypto.randomUUID() } }))
    })
  }

  preparing(peer: string) { return this.pending.has(this.core.key(peer)) }

  async add(peer: string, files: File[]) {
    if (!files.length) return
    const key = this.core.key(peer)
    if (this.core.s.sending[key]) throw new Error(t('消息正在发送，请稍后添加附件'))
    const epoch = this.epoch
    // Serialize all three input paths per draft, in the order of the user's gestures.
    const previous = this.pending.get(key)
    const scope = previous?.scope ?? {}
    const next = (previous?.task ?? Promise.resolve()).catch(() => {}).then(() => this.append(key, epoch, scope, files))
    this.pending.set(key, { task: next, scope })
    this.core.update(() => {})
    try { await next }
    finally {
      if (this.pending.get(key)?.task === next) {
        this.pending.delete(key)
        this.core.update(() => {})
      }
    }
  }

  private async append(key: string, epoch: number, scope: object, files: File[]) {
    if (this.epoch !== epoch || this.pending.get(key)?.scope !== scope) return
    if (files.length + (this.drafts.get(key)?.items.length ?? 0) > 4) throw new Error(t('一条消息最多 4 个附件'))
    const items: Draft[] = []
    for (const file of files) items.push(await prepare(file))
    if (this.epoch !== epoch || this.pending.get(key)?.scope !== scope) return
    const all = [...(this.drafts.get(key)?.items ?? []), ...items]
    if (all.length > 4 || all.reduce((n, f) => n + f.spec.size, 0) > FILE_LIMIT) throw new Error(t('每条消息最多 4 件、合计 30 MB'))
    this.drafts.set(key, { id: crypto.randomUUID(), items: all })
  }

  remove(peer: string, id: string) {
    const key = this.core.key(peer)
    if (this.core.s.sending[key]) return
    const items = this.selection(peer)?.items.filter(f => f.spec.id !== id)
    if (items?.length) this.drafts.set(key, { id: crypto.randomUUID(), items })
    else this.drafts.delete(key)
    this.core.update(() => {})
  }

  async send(owner: string, to: string, text: string, selection: Selection) {
    const files = await this.stage(owner, to, selection)
    await this.core.request('message.send', { to, text, id: selection.id, files })
    this.consume(to, selection)
  }

  consume(key: string, selection = this.selection(key)) {
    if (this.selection(key) === selection) {
      this.drafts.delete(this.core.key(key))
      this.pending.delete(this.core.key(key))
    }
    this.staging.delete(this.core.key(key))
  }

  forgetRoom(id: string) {
    const thread = 'room:' + id
    for (const key of [...this.drafts.keys(), ...this.pending.keys(), ...this.staging.keys()]) {
      const [, peer] = JSON.parse(key)
      if (peer === thread || peer.startsWith(thread + ':card:')) {
        this.drafts.delete(key)
        this.pending.delete(key)
        this.staging.delete(key)
      }
    }
    for (const key of this.manifests.keys()) if (JSON.parse(key)[2] === thread) this.manifests.delete(key)
    if (typeof document !== 'undefined') for (const modal of Array.from(document.querySelectorAll<HTMLDialogElement>('dialog[data-room]'))) {
      if (modal.dataset.room === id) modal.remove()
    }
  }

  async stage(owner: string, to: string, selection: Selection) {
    const total = selection.items.reduce((n, f) => n + f.spec.size, 0)
    const key = this.core.key(to)
    let staged = 0
    for (const { spec, blob } of selection.items) {
      for (let offset = 0; offset < blob.size; offset += PANEL_PART) {
        if (this.core.s.username !== owner) throw new Error(t('账号已切换'))
        const bytes = new Uint8Array(await blob.slice(offset, offset + PANEL_PART).arrayBuffer())
        const input = { owner, id: spec.id, part: offset / PANEL_PART, data: base64(bytes) }
        for (let attempt = 0; ; attempt++) {
          try { await this.core.request('attachment.stage', input); break }
          catch (error) {
            const reason = String((error as {code?: string})?.code ?? '') + ' ' + String(error)
            if (!/rate.limit|too many|429/i.test(reason) || attempt >= 5 || this.core.s.username !== owner) throw error
            await new Promise(resolve => setTimeout(resolve, 400 * 2 ** attempt))
          }
        }
        staged += bytes.length
        const percent = Math.floor(100 * staged / total)
        if (this.staging.get(key) !== percent && this.core.s.username === owner) {
          this.staging.set(key, percent)
          this.core.update(() => {})
        }
      }
    }
    if (this.core.s.username !== owner) throw new Error(t('账号已切换'))
    return selection.items.map(f => f.spec)
  }

  info(message: AttachmentMessage, id: string) {
    const key = JSON.stringify([this.core.s.username, message.from, 'roomId' in message ? 'room:' + message.roomId : message.to, message.id, id])
    let value = this.manifests.get(key)
    if (!value) {
      value = this.core.request<{info: AttachmentInfo}>('attachment.read', { messageId: message.id, id })
        .then(({ info }) => info)
        .catch(error => { this.manifests.delete(key); throw error })
      if (this.manifests.size >= 128) this.manifests.delete(this.manifests.keys().next().value!)
      this.manifests.set(key, value)
    }
    return value
  }

  async bytes(message: AttachmentMessage, id: string, info: AttachmentInfo) {
    const epoch = this.epoch
    const bytes = new Uint8Array(info.size)
    for (let offset = 0; offset < bytes.length; offset += NETWORK_PART) {
      const { data } = await this.core.request<{data: string}>('attachment.read', { messageId: message.id, id, part: offset / NETWORK_PART })
      if (epoch !== this.epoch) throw new Error(t('账号已切换'))
      const raw = atob(data)
      if (raw.length !== Math.min(NETWORK_PART, bytes.length - offset)) throw new Error(t('文件长度不符'))
      bytes.set(Uint8Array.from(raw, char => char.charCodeAt(0)), offset)
    }
    if (await digest(bytes.buffer) !== info.hash || epoch !== this.epoch) throw new Error(t('附件校验失败'))
    return bytes.buffer
  }
}
