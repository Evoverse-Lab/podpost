import { t } from '../i18n'
// 卡片编辑器: writes a new card or reviews an agent's draft.
import { inlineNotice } from './notice'
import { h, icon } from '../dom'
import { mentionsOf, targetName } from '../state/participants'
import { button, check, mentionField, peoplePicker } from './participants'
import { draftFiles, pasteFiles, picker } from './attachments'
import { parseTags, relativeTime } from '../format'
import { callout, cardView } from '../pieces'
import type { Editor } from '../state'
import type { AppContext } from '../types'

export function cardEditor(ctx: AppContext): HTMLElement {
  const { store } = ctx
  const editor = store.s.editor!
  const form = editor.room, rooms = store.rooms
  const close = () => form ? rooms.keepCard(false) : store.review.closeEditor()
  const save = () => form ? rooms.keepCard(true) : void store.review.saveCard(false)
  const destination = form?.roomId ? rooms.active?.name ?? t('房间') : editor.to
  const single = !form?.roomId && form?.people.selected.length === 1 && form.people.selected[0]?.target.kind === 'human'
  const draft = editor.draft
  const current = draft ? store.s.work.drafts.find((item) => item.id === draft.id) : undefined
  const conflict = !!draft && current?.version !== draft.version
  const change = (fields: Partial<Editor>) => {
    store.update(s => {
      if (!s.editor) return
      s.editor = { ...s.editor, ...fields, dirty: true, error: '' }
    })
  }
  const previewCard = { ...editor.card, tags: parseTags(editor.tags) }

  const screen = h('section', { class: 'screen' })
  screen.append(
    h(
      'div',
      { class: 'toolbar' },
      h(
        'button',
        {
          class: 'icon-btn',
          attrs: { disabled: editor.busy, title: t('返回'), 'aria-label': t('返回'), 'data-drop': 'nav:back', 'data-drop-label': t('→ 返回') },
          on: { click: () => (editor.dirty ? store.review.updateEditor({ leaving: true }) : close()) }
        },
        icon('back', 16)
      ),
      h('div', { class: 'titles grow' }, h('strong', { text: draft ? t('审阅卡片') : form && !form.roomId ? t('发卡片') : t('写卡片') }), destination ? h('span', { text: t("发送给 {0}", destination) }) : null),
      draft ? h('span', { class: 'chip todo nowrap', text: t('待审批') }) : null
    )
  )

  const body = h('div', { class: 'scroll pad', attrs: { 'data-scroll': 'editor' } })
  if (draft) {
    body.append(
      callout(
        'accent',
        t('仅自己可见'),
        h('span', { text: t("{0} 准备了一张卡片；批准后才会发送给 {1}。", draft.agent, editor.to) }),
        h('div', { class: 'row wrap tiny muted' }, h('span', { text: t(`来源任务`) }), h('span', { class: 'nowrap', text: relativeTime(draft.at) }))
      )
    )
  }
  if (conflict) {
    body.append(
      callout(
        'warn',
        t('此草稿已有新版本'),
        h('span', { text: t('本地文字保留供对照，不会覆盖新版本。') }),
        current
          ? h('button', { class: 'btn sm', on: { click: () => store.review.startCard(editor.to, { draft: current }) } }, t('查看最新版'))
          : null
      )
    )
  }

  body.append(
    h(
      'div',
      { class: 'segmented', attrs: { role: 'tablist' } },
      h(
        'button',
        {
          class: `segment${editor.preview ? '' : ' on'}`,
          on: { click: () => store.review.updateEditor({ preview: false }) }
        },
        t('编辑')
      ),
      h(
        'button',
        {
          class: `segment${editor.preview ? ' on' : ''}`,
          on: { click: () => store.review.updateEditor({ preview: true }) }
        },
        t('预览')
      )
    )
  )

  if (form && !editor.preview) {
    const changed = () => change({})
    if (!form.roomId) body.append(h('div', { class: 'field' }, h('strong', { text: t('参与者') }),
      peoplePicker(form.people, rooms.directory().filter(choice => rooms.enabled || choice.target.kind === 'human'), () => {
        if (!rooms.enabled && form.people.selected.length > 1) form.people.selected = form.people.selected.slice(-1)
        const ids = new Set(rooms.editorChoices(form).map(c => c.target.id))
        if (Array.isArray(form.assignees)) form.assignees = form.assignees.filter(id => ids.has(id))
        form.body.tokens = form.body.tokens.filter(({ mention }) => mention.kind === 'all' || ids.has(mention.id))
        changed()
      }, editor.busy)))
    const owners = h('div', { class: 'field' }, h('strong', { text: t('负责人') }))
    const switchTo = (all: boolean) => { form.assignees = all ? 'all' : []; changed() }
    owners.append(h('div', { class: 'segmented' },
      button(t('全员'), () => switchTo(true), editor.busy, 'segment' + (form.assignees === 'all' ? ' on' : '')),
      button(t('指定负责人'), () => switchTo(false), editor.busy, 'segment' + (form.assignees !== 'all' ? ' on' : ''))))
    if (form.assignees !== 'all') for (const { target } of rooms.editorChoices(form)) {
      owners.append(check(targetName(target), form.assignees.includes(target.id), on => {
        if (Array.isArray(form.assignees)) {
          form.assignees = form.assignees.filter(id => id !== target.id)
          if (on) form.assignees.push(target.id)
        }
        changed()
      }, editor.busy))
    }
    if (single) body.append(h('span', { class: 'hint small muted', text: t('将发送到私聊') + (store.chat.attachments.selection(rooms.fileKey(form)) ? t('，附件将单独发送。') : '。') }))
    else if (rooms.enabled) body.append(owners)
  }
  if (editor.preview) {
    body.append(cardView(ctx, previewCard, { compact: true }))
  } else {
    const kind = h(
      'div',
      { class: 'segmented', attrs: { role: 'group', 'aria-label': t('卡片类型') } },
      h(
        'button',
        {
          class: `segment${editor.card.kind === 'todo' ? ' on' : ''}`,
          attrs: { disabled: editor.busy },
          on: { click: () => change({ card: { ...editor.card, kind: 'todo' } }) }
        },
        t('代办卡片')
      ),
      h(
        'button',
        {
          class: `segment${editor.card.kind === 'todo' ? '' : ' on'}`,
          attrs: { disabled: editor.busy },
          on: { click: () => change({ card: { ...editor.card, kind: 'info' } }) }
        },
        t('普通卡片')
      )
    )
    const title = h('input', {
      class: 'input',
      attrs: { value: editor.card.title, placeholder: t('一句话说明这张卡片'), 'aria-label': t('标题'), disabled: editor.busy, 'data-focus': 'editor-title' }
    })
    title.addEventListener('input', () => change({ card: { ...editor.card, title: title.value } }))
    const content = h('textarea', {
      class: 'textarea',
      attrs: { rows: '7', placeholder: t('用 Markdown 写下要分享的上下文'), 'aria-label': t('正文'), disabled: editor.busy, 'data-focus': 'editor-content' }
    })
    content.value = editor.card.content
    let contentField: HTMLElement = content
    if (form) {
      const key = rooms.fileKey(form)
      contentField = mentionField(content, form.body, rooms.editorChoices(form), () => change({ card: { ...editor.card, content: content.value } }))
      content.onpaste = e => pasteFiles(ctx, key, e, content)
    } else content.addEventListener('input', () => change({ card: { ...editor.card, content: content.value } }))
    const tags = h('input', {
      class: 'input',
      attrs: { value: editor.tags, placeholder: t('用逗号分隔，可不填'), 'aria-label': t('标签'), disabled: editor.busy, 'data-focus': 'editor-tags' }
    })
    tags.addEventListener('input', () => change({ tags: tags.value }))
    body.append(
      h('div', { class: 'field' }, h('label', { text: t('卡片类型') }), kind),
      h('div', { class: 'field' }, h('label', { text: t('标题') }), title),
      h('div', { class: 'field' }, h('label', { text: t('正文') }), contentField),
      h('div', { class: 'field' }, h('label', { text: t('标签') }), tags, h('span', { class: 'hint', text: t('标签帮助对方按主题筛选。') }))
    )
  }

  if (form) {
    for (const target of single ? [] : mentionsOf(form.body)) {
      if (target.kind === 'all' || (Array.isArray(form.assignees) && form.assignees.includes(target.id))) continue
      body.append(button(t('将 @') + targetName(target) + t(' 设为负责人'), () => {
        form.assignees = [...(Array.isArray(form.assignees) ? form.assignees : []), target.id]
        change({})
      }, editor.busy))
    }
    const key = rooms.fileKey(form)
    body.append(draftFiles(ctx, key))
    if (!editor.preview && !editor.busy) body.append(picker(ctx, key))
  }
  if (editor.error) body.append(inlineNotice(editor.error, draft ? t('未保存') : t('发送未确认')))
  if (editor.leaving) {
    body.append(
      callout(
        'warn',
        t('有未保存的修改'),
        h(
          'div',
          { class: 'row wrap' },
          h('button', { class: 'btn sm', attrs: { disabled: editor.busy || conflict }, on: { click: save } }, t('保存并返回')),
          h('button', { class: 'btn sm', on: { click: close } }, t('放弃修改')),
          h('button', { class: 'btn sm ghost', on: { click: () => store.review.updateEditor({ leaving: false, nextTab: undefined }) } }, t('继续编辑'))
        )
      )
    )
  }
  screen.append(body)

  const footer = h('div', { class: 'sticky-actions' })
  const left = h('div', { class: 'row' })
  const right = h('div', { class: 'row' })
  const missing = !previewCard.title.trim() || !previewCard.content.trim()
  if (draft) {
    left.append(
      h('button', { class: 'btn sm', attrs: { disabled: editor.busy || conflict }, on: { click: save } }, t('保存修改')),
      h(
        'button',
        {
          class: 'btn sm danger',
          attrs: { disabled: editor.busy },
          on: { click: () => void store.review.rejectEditor() }
        },
        t('退回修改')
      )
    )
    right.append(
      h(
        'button',
        {
          class: 'btn primary sm',
          attrs: { disabled: editor.busy || conflict },
          on: { click: () => void store.review.approveEditor() }
        },
        icon('check', 13),
        editor.busy ? t('处理中…') : t("批准并发送给 {0}", editor.to)
      )
    )
  } else {
    left.append(
      h('button', { class: 'btn sm', attrs: { disabled: editor.busy }, on: { click: save } }, t('保留草稿'))
    )
    right.append(
      h(
        'button',
        {
          class: 'btn primary sm',
          attrs: { disabled: editor.busy || missing || (form ? (!form.roomId && !form.people.selected.length) || (!single && !form.assignees.length) || store.chat.attachments.preparing(rooms.fileKey(form)) : store.s.ws !== 'connected') },
          on: { click: () => form ? void rooms.sendCard() : void store.review.saveCard(true) }
        },
        icon('upload', 13),
        editor.busy ? t('正在发送…') : form ? t('发送卡片') : t("发送给 {0}", editor.to)
      )
    )
  }
  footer.append(left, right)
  if (!draft && missing) footer.append(h('span', { class: 'tiny muted nowrap', text: t('填写标题和正文') }))
  screen.append(footer)
  return screen
}
