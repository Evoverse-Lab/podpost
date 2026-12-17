import { t } from '../i18n'
import type { Mention } from '../../protocol'
import { botAvatar } from '../agent-icon'
import { h, icon } from '../dom'
import { avatar } from '../pieces'
import { editText, targetName, type MentionDraft, type Participant, type PeopleForm } from '../state/participants'

export function button(label: string, click: () => void, disabled = false, cls = 'btn sm') {
  return h('button', { class: cls, text: label, attrs: { type: 'button', disabled }, on: { click } })
}
export function check(label: string, checked: boolean, change: (enabled: boolean) => void, disabled = false) {
  const box = h('input', { attrs: { type: 'checkbox', checked, disabled, 'aria-label': label } })
  box.onchange = () => change(box.checked)
  return h('label', { class: 'check' }, box, label)
}
export function peoplePicker(form: PeopleForm, choices: Participant[], changed: () => void, disabled = false) {
  // A selected Bot can disappear from a live tree refresh while its host is offline.
  const candidates = [...choices, ...form.selected.filter(item => !choices.some(choice => choice.target.id === item.target.id))]
  const wrap = h('div', { class: 'people-picker' })
  const search = h('input', { class: 'input', attrs: { type: 'search', value: form.query, placeholder: t('搜索同事或 Bot'), 'aria-label': t('搜索同事或 Bot'), 'data-focus': 'room-people', disabled } })
  const list = h('div', { class: 'people-choices' })
  const paint = () => {
    list.replaceChildren()
    const query = form.query.trim().toLowerCase()
    for (const kind of ['human', 'bot'] as const) {
      const matches = candidates.filter(({target}) => target.kind === kind && targetName(target).toLowerCase().includes(query))
      if (!matches.length) continue
      list.append(h('strong', { class: 'section-title', text: kind === 'human' ? t('同事') : t('我的 Bot') }))
      for (const choice of matches) {
        const { target, bot } = choice
        const row = check(targetName(target), form.selected.some(item => item.target.id === target.id), on => {
          form.selected = form.selected.filter(item => item.target.id !== target.id)
          if (on) form.selected.push(choice)
          changed()
        }, disabled)
        if (bot) row.append(botAvatar(bot.agent), h('small', { class: 'muted', text: bot.host.kind === 'remote' ? bot.host.environment : t('本机') }))
        list.append(row)
      }
    }
    if (!list.childElementCount) list.append(h('span', { class: 'hint', text: t('没有匹配的成员') }))
  }
  search.oninput = () => { form.query = search.value; paint() }
  paint()
  wrap.append(search, list)
  return wrap
}

export function mentionField(input: HTMLTextAreaElement, draft: MentionDraft, choices: Participant[], change: () => void) {
  const menuId = 'mention-' + (input.dataset.focus ?? 'composer')
  const menu = h('div', { class: 'mention-menu', attrs: { id: menuId, role: 'listbox', 'aria-label': t('选择提及成员'), hidden: true } })
  const wrap = h('div', { class: 'mention-field' }, input, menu)
  input.value = draft.text
  let index = 0, start = 0, options: Mention[] = []
  const agents = new Map(choices.map(choice => [choice.target.id, choice.bot?.agent]))
  const hide = () => {
    menu.hidden = true
    input.setAttribute('aria-expanded', 'false')
    input.removeAttribute('aria-activedescendant')
  }
  const choose = (target: Mention) => {
    const label = '@' + targetName(target)
    input.setRangeText(label + ' ', start, input.selectionStart, 'end')
    editText(draft, input.value, input.selectionStart)
    draft.tokens.push({ start, end: start + label.length, mention: target })
    hide()
    input.focus()
    change()
  }
  const show = () => {
    const match = /(?<![A-Za-z0-9._+-])@([^\s@]*)$/u.exec(input.value.slice(0, input.selectionStart))
    if (!match || input.selectionStart !== input.selectionEnd || input.disabled) { hide(); return }
    start = input.selectionStart - match[1]!.length - 1
    const needle = match[1]!.toLowerCase()
    const matches = choices.map(c => c.target).filter(t => targetName(t).toLowerCase().includes(needle))
    options = [...(t('全员').includes(needle) ? [{ kind: 'all' } as const] : []),
      ...matches.filter(t => t.kind === 'human'), ...matches.filter(t => t.kind === 'bot')]
    if (!options.length) { hide(); return }
    index = Math.min(index, options.length - 1)
    menu.replaceChildren()
    let previous = ''
    options.forEach((target, i) => {
      const group = target.kind === 'bot' ? 'Bot' : t('同事')
      if (previous !== group) menu.append(h('div', { class: 'section-title', text: group }))
      previous = group
      const id = menuId + ':' + (target.kind === 'all' ? 'all' : encodeURIComponent(target.id))
      const option = h('button', { class: 'mention-option', attrs: { id, type: 'button', role: 'option',
        'aria-selected': String(index === i), tabindex: -1 } },
        target.kind === 'bot' ? botAvatar(agents.get(target.id)) : target.kind === 'human' ? avatar(target.username, 'xs') :
          h('span', { class: 'mention-all' }, icon('users', 13)),
        h('span', { class: 'mention-option-name' }, h('strong', { text: '@' + targetName(target) }),
          target.kind === 'bot' ? h('small', { text: target.owner }) : null))
      option.onmousedown = e => e.preventDefault()
      option.onclick = () => choose(target)
      menu.append(option)
    })
    menu.hidden = false
    input.setAttribute('aria-expanded', 'true')
    const active = menu.querySelector('[aria-selected=true]')
    if (active) {
      input.setAttribute('aria-activedescendant', active.id)
      const item = active.getBoundingClientRect(), box = menu.getBoundingClientRect()
      if (item.bottom > box.bottom) menu.scrollTop += item.bottom - box.bottom
      if (item.top < box.top) menu.scrollTop += item.top - box.top
    }
  }
  input.setAttribute('aria-autocomplete', 'list')
  input.setAttribute('aria-controls', menuId)
  input.setAttribute('aria-haspopup', 'listbox')
  input.setAttribute('aria-expanded', 'false')
  input.addEventListener('input', () => { editText(draft, input.value, input.selectionStart); index = 0; show(); change() })
  input.addEventListener('focus', () => {
    // App.render restores the caret immediately after focusing the replacement field.
    queueMicrotask(() => { if (document.activeElement === input) show() })
  })
  input.addEventListener('click', show)
  input.addEventListener('blur', hide)
  input.addEventListener('keyup', e => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) show() })
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || menu.hidden) return
    if (event.key === 'Enter') choose(options[index]!)
    else if (event.key === 'Escape') hide()
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      index = (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length
      show()
    } else return
    event.preventDefault()
    event.stopImmediatePropagation()
  })
  return wrap
}
