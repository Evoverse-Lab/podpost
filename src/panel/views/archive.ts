import { t } from '../i18n'
import { h } from '../dom'
import type { AppContext } from '../types'
import { inlineNotice } from './notice'
import { button } from './participants'
import type { ArchiveForm } from '../state/archives'

export function archiveReceipt(form: ArchiveForm | undefined) {
  return form?.phase === 'saved'
    ? h('div', { class: 'room-archive small', attrs: { role: 'status' }, text: t('已归档到 Hindsight · ') + form.feedback })
    : null
}

export function archiveDialog(ctx: AppContext) {
  const { store } = ctx
  const { kb, s, rooms } = store, { archives } = rooms
  const form = archives.active
  if (!form || !store.session.canArchive || s.tab !== 'chat') return null
  const { target } = form
  if ('peer' in target ? s.peer !== target.peer || rooms.activeRoomId : rooms.activeRoomId !== target.roomId) return null
  const cancel = () => archives.cancel(form)
  const saving = form.phase === 'saving'
  const overlay = h('div', { class: 'modal', on: { pointerdown: event => { if (event.target === overlay) cancel() } } })
  const dialog = h('section', { class: 'dialog room-archive', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'archive-title' } },
    h('h3', { attrs: { id: 'archive-title' }, text: target.cardId ? t('归档卡片到 Hindsight') : t('归档线程到 Hindsight') }),
    h('p', { text: target.cardId ? t('将卡片的标题和正文复制到选定的知识库。') : t('将线程的可见消息复制到选定的知识库。附件仍保存在 Podpost。') }))
  const actions = h('div', { class: 'actions' })
  if (saving) {
    dialog.append(h('p', { attrs: { role: 'status' }, text: t('归档中…') }))
  } else if (s.kbBanksBusy) {
    dialog.append(h('p', { attrs: { role: 'status' }, text: t('正在读取 Hindsight 知识库…') }))
  } else if (s.kbBanksError || !kb.writableBanks.length) {
    dialog.append(s.kbBanksError ? inlineNotice(s.kbBanksError, t('Hindsight 知识库读取失败'))
      : h('p', { text: t('没有可用于归档的知识库。') }))
    actions.append(button(t('重新加载'), () => void kb.kbLoadBanks()))
  } else {
    const banks = kb.writableBanks
    const select = h('select', { class: 'select', attrs: { 'aria-label': t('目标知识库'), 'data-focus': 'archive-bank' } },
      h('option', { attrs: { value: '' }, text: t('选择目标知识库') }),
      ...banks.map(bank => h('option', { attrs: { value: bank.id }, text: bank.name || bank.id })))
    select.value = banks.some(bank => bank.id === form.bank) ? form.bank : ''
    select.onchange = () => {
      form.bank = select.value
      form.phase = 'select'
      form.feedback = ''
      rooms.draw()
    }
    dialog.append(select)
    if (kb.missingWritePermissions) dialog.append(h('p', { text: t('部分知识库未声明写入权限，归档时由 Hindsight 检查。') }))
    actions.append(button(t('重新加载'), () => void kb.kbLoadBanks()),
      button(form.phase === 'error' ? t('重试归档') : t('确认归档'), () => void archives.submit(form), !select.value, 'btn sm primary'))
  }
  if (form.phase === 'error') dialog.append(inlineNotice(form.feedback, t('归档失败，请重试')))
  const cancelButton = button(t('取消'), cancel, saving, 'btn sm ghost')
  cancelButton.dataset.focus = 'archive-cancel'
  actions.prepend(cancelButton)
  dialog.append(actions)
  overlay.append(dialog)
  requestAnimationFrame(() => {
    if (overlay.isConnected && !saving && !overlay.contains(document.activeElement)) cancelButton.focus()
  })
  return overlay
}
