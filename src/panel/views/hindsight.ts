import { t } from '../i18n'
import { h } from '../dom'
import type { DeskState } from '../state/core'
import { inlineNotice } from './notice'
import { button } from './participants'

export function hindsightCard(store: DeskState) {
  const state = store.hindsight, { status, busy } = state
  const title = t('Hindsight 知识库（可选）')
  const summary = status.connected ? (status.bankCount === undefined ? t('已连接') : t('已连接 · {0} 个知识库', status.bankCount))
    : status.configured ? t('连接异常') : t('未配置')
  const card = h('section', { class: 'settings-card hindsight-settings' },
    h('button', {
      class: 'settings-link hindsight-toggle', attrs: { type: 'button', 'aria-label': title, 'aria-expanded': state.expanded,
        'aria-controls': state.expanded ? 'hindsight-fields' : undefined, disabled: !!busy },
      data: { focus: 'hindsight' }, on: { click: () => state.toggle() }
    }, h('strong', { text: title }), h('span', { class: 'chip' + (status.connected ? ' primary' : ''), text: summary })))
  if (status.lastError) card.append(inlineNotice(status.lastError, t('Hindsight 连接异常')))
  if (!state.expanded) return card

  const form = h('form', { class: 'credentials-form', attrs: { id: 'hindsight-fields' },
    on: { submit: event => { event.preventDefault(); void state.run('configure') } } })
  const field = (key: 'url' | 'apiKey', label: string, placeholder: string, type: string) => {
    const id = 'hindsight-' + key
    const input = h('input', { class: 'input', attrs: { id, type, value: state[key], placeholder,
      autocomplete: 'off', spellcheck: 'false', 'data-focus': id, disabled: !!busy } })
    input.oninput = () => {
      state[key] = input.value
      state.result = null
      form.querySelector('.connection-result')?.remove()
      hint.textContent = keyHint()
    }
    return h('div', { class: 'field' }, h('label', { attrs: { for: id }, text: label }), input)
  }
  const keyHint = () => state.reusesKey ? t('同一地址留空可沿用已保存的 API Key。')
    : status.hasApiKey ? t('如新地址需要认证，请填写该服务的 API Key。') : ''
  const hint = h('p', { class: 'hint', text: keyHint() })
  form.append(field('url', t('Hindsight 服务地址'), 'http://localhost:8888', 'url'),
    field('apiKey', t('API Key（可选）'), status.hasApiKey ? t('已保存') : t('输入 API Key'), 'password'), hint,
    h('div', { class: 'connection-actions' },
      button(busy === 'test' ? t('测试中…') : t('测试连接'), () => void state.run('test'), !!busy),
      h('button', { class: 'btn sm primary', attrs: { type: 'submit', disabled: !!busy } },
        busy === 'configure' ? t('连接中…') : t('保存并连接'))))
  if (status.configured) form.append(button(busy === 'disconnect' ? t('断开中…') : t('断开连接'),
    () => void state.run('disconnect'), !!busy, 'btn sm ghost hindsight-disconnect'))
  if (state.result) form.append(h('div', { class: 'connection-result', attrs: { role: 'status' } },
    state.result.ok ? h('span', { class: 'hint', text: state.result.text }) : inlineNotice(state.result.text, t('Hindsight 操作未完成'))))
  card.append(form)
  return card
}
