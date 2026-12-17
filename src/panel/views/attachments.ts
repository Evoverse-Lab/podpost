import { t } from '../i18n'
import { h } from '../dom'
import { frameApi, problem } from '../bridge'
import type { AttachmentMessage } from '../state/attachments'
import type { AppContext } from '../types'

function size(bytes: number) {
  return bytes < 1048576 ? Math.max(1, Math.round(bytes / 1024)) + ' KiB' : (bytes / 1048576).toFixed(1) + ' MiB'
}

export function addFiles(ctx: AppContext, peer: string, files: File[]) {
  void ctx.store.chat.attachments.add(peer, files).catch(error => ctx.store.ui.toast(problem(error), 'error'))
}

export function pasteFiles(ctx: AppContext, peer: string, event: ClipboardEvent, textarea: HTMLTextAreaElement) {
  const data = event.clipboardData
  if (!data) return
  const files = Array.from(data.files ?? [])
  const items = Array.from(data.items ?? []).filter(item => item.kind === 'file')
  if (!files.length && !items.length && !data.types?.includes('Files')) return
  event.preventDefault()
  // The two lists normally describe the same files. Snapshot the more complete
  // list while the clipboard is readable, keeping repeats and their original order.
  const selected = items.length > files.length ? items.map(item => item.getAsFile()) : files
  const readable: File[] = []
  selected.forEach((file, index) => {
    if (!file) return
    const type = items[index]?.type
    readable.push(!file.type && type ? new File([file], file.name || '', { type }) : file)
  })
  const text = data.getData('text/plain')
  if (text) {
    textarea.setRangeText(text, textarea.selectionStart, textarea.selectionEnd, 'end')
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  }
  if (!selected.length || readable.length < selected.length) ctx.toast(t('部分剪贴板文件无法读取，请用附件按钮选择文件'), 'error')
  addFiles(ctx, peer, readable)
}

export function picker(ctx: AppContext, peer: string) {
  const input = h('input', { attrs: { type: 'file', multiple: true, hidden: true } })
  input.onchange = () => { addFiles(ctx, peer, Array.from(input.files ?? [])); input.value = '' }
  const button = h('button', { class: 'btn ghost sm', attrs: { title: t('添加附件'), disabled: ctx.store.s.sending[ctx.store.key(peer)] }, on: { click: () => input.click() } }, t('附件'))
  return h('span', {}, input, button)
}

export function draftFiles(ctx: AppContext, peer: string) {
  const row = h('div', { class: 'attachment-drafts' })
  for (const file of ctx.store.chat.attachments.selection(peer)?.items ?? []) {
    row.append(h('div', { class: 'attachment-draft' },
      file.preview ? h('img', { attrs: { src: file.preview, alt: '' } }) : null,
      h('span', { text: file.spec.name + ' · ' + size(file.spec.size) + (file.preview === null ? t(' · 无法预览') : '') }),
      h('button', { class: 'btn sm ghost', attrs: { title: t('移除 ') + file.spec.name, disabled: ctx.store.s.sending[ctx.store.key(peer)] },
        on: { click: () => ctx.store.chat.attachments.remove(peer, file.spec.id) } }, t('移除'))))
  }
  return row
}

export function attachmentRow(ctx: AppContext, message: AttachmentMessage, id: string) {
  const holder = h('div', { class: 'attachment-file', text: t('读取附件…') })
  if ('sendState' in message && (message.sendState === 'sending' || message.sendState === 'failed')) {
    holder.textContent = message.sendState === 'sending' ? t('正在发送附件…') : t('附件待重试')
    return holder
  }
  const store = ctx.store.chat.attachments
  const load = async () => {
    try {
      const info = await store.info(message, id)
      if (!holder.isConnected) return
      const image = info.mime.startsWith('image/') && info.mime !== 'image/svg+xml'
      const button = h('button', { class: 'btn sm', text: image ? t('查看大图') : t('下载') })
      holder.replaceChildren(h('span', { text: info.name + ' · ' + size(info.size) }), button)
      if (image && info.thumb) {
        const preview = h('button', { class: 'attachment-thumb', attrs: { title: t('查看大图') } },
          h('img', { attrs: { src: 'data:image/jpeg;base64,' + info.thumb, alt: info.name } }))
        preview.onclick = () => button.click()
        holder.prepend(preview)
      }
      button.onclick = async () => {
        button.disabled = true
        try {
          const owner = ctx.store.s.username
          const bytes = await store.bytes(message, id, info)
          if (ctx.store.s.username !== owner || ('roomId' in message && !ctx.store.rooms.list.some(r => r.id === message.roomId))) return
          const dialog = h('dialog', { class: 'attachment-dialog', attrs: { 'data-attachment': true, 'data-room': 'roomId' in message ? message.roomId : undefined } })
          dialog.append(h('h3', { text: info.name }))
          if (image) {
            const reader = new FileReader()
            reader.onload = () => { if (dialog.isConnected) dialog.prepend(h('img', { attrs: { src: String(reader.result), alt: info.name } })) }
            reader.readAsDataURL(new Blob([bytes], { type: info.mime }))
          }
          const save = h('button', { class: 'btn primary', text: t('保存文件') })
          save.onclick = async () => {
            try {
              const files = frameApi()?.files
              if (!files) throw new Error(t('当前面板不支持保存文件'))
              const result = await files.saveAs({ suggestedName: info.name, mimeType: info.mime, data: bytes })
              if (result.status === 'saved') dialog.close()
            } catch (error) { ctx.store.ui.toast(problem(error), 'error') }
          }
          dialog.append(h('div', { class: 'row' }, save,
            h('button', { class: 'btn', on: { click: () => dialog.close() } }, t('关闭'))))
          dialog.onclose = () => dialog.remove()
          document.body.append(dialog)
          dialog.showModal()
        } catch (error) { ctx.store.ui.toast(problem(error), 'error') }
        finally { button.disabled = false }
      }
    } catch {
      holder.replaceChildren(h('button', { class: 'btn sm', on: { click: () => void load() } }, t('附件暂不可用 · 重试')))
    }
  }
  void load()
  return holder
}
