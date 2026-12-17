import { t } from '../i18n'
import { h } from '../dom'
import type { DeskState } from '../state/core'
import { credentialsBanner, inlineNotice } from './notice'
import { button } from './participants'
import { languagePicker } from './language'

function logoutActions(store: DeskState) {
  const { settings } = store
  const confirm = (value: boolean) => {
    settings.confirmLogout(value)
    document.querySelector<HTMLElement>(value ? '[data-focus=cancel-logout]' : '[data-focus=logout]')?.focus()
  }
  return h('div', { class: 'settings-logout row wrap' }, settings.confirmingLogout
    ? h('button', { class: 'btn sm danger', attrs: { type: 'button', disabled: settings.connectionBusy },
      on: { click: () => void settings.logout() } }, t('确认退出账号'))
    : h('button', { class: 'btn sm ghost', attrs: { type: 'button', disabled: settings.connectionBusy, 'data-focus': 'logout' },
      on: { click: () => confirm(true) } }, t('退出账号')),
    settings.confirmingLogout ? h('button', { class: 'btn sm ghost', attrs: { type: 'button', 'data-focus': 'cancel-logout' },
      on: { click: () => confirm(false) } }, t('取消')) : null)
}

export function accountForm(store: DeskState) {
  const { s, settings } = store, draft = settings.connection
  const register = draft.mode === 'register'
  const busy = settings.connectionBusy
  const form = h('form', { class: 'credentials-form', attrs: { id: 'settings-credentials' },
    on: { submit: event => { event.preventDefault(); void settings.saveSettings() } } })
  const submit = h('button', { class: 'btn primary', attrs: { type: 'submit', disabled: !settings.canSubmitConnection } },
    s.settingsBusy ? t('验证中…') : register ? t('注册并登录') : t('登录'))

  const field = (key: 'url' | 'username' | 'secret' | 'inviteCode', id: string, label: string,
    placeholder: string, type = 'text', autocomplete = 'off') => {
    const input = h('input', { class: 'input', attrs: { id, type, placeholder, autocomplete, value: draft[key],
      'data-focus': id, disabled: busy, spellcheck: 'false',
      'aria-invalid': key === 'secret' && s.username && s.hasToken === false ? 'true' : undefined } })
    input.oninput = () => {
      draft[key] = input.value
      if (key === 'url') {
        settings.connectionResult = null
        form.querySelector('.connection-result')?.remove()
      }
      submit.disabled = !settings.canSubmitConnection
    }
    return h('div', { class: 'field' }, h('label', { attrs: { for: id }, text: label }), input)
  }

  if (s.username) form.append(h('p', { class: 'hint', text: t('更换服务器或账号后会切出当前会话。') }))
  form.append(field('url', 'settings-server', t('服务器地址'), 'https://podpost.example.com', 'url'),
    h('div', { class: 'connection-modes connection-login-modes', attrs: { role: 'group', 'aria-label': t('登录方式') } },
      ...(['login', 'register'] as const).map(mode => h('button', { class: 'connection-mode',
        attrs: { type: 'button', 'aria-pressed': draft.mode === mode, disabled: busy },
        data: { focus: 'login:' + mode }, on: { click: () => settings.selectLoginMode(mode) } },
        mode === 'login' ? t('账号登录') : t('邀请码注册')))),
    field('username', 'settings-name', t('用户名'), t('输入用户名'), 'text', 'username'),
    field('secret', 'settings-password', t('密码'), t('输入账号密码'), 'password', register ? 'new-password' : 'current-password'))
  if (register) form.append(field('inviteCode', 'settings-invite', t('邀请码'), t('输入服务器提供的邀请码'), 'password'))
  form.append(h('div', { class: 'connection-actions' }, button(settings.testingConnection ? t('测试中…') : t('测试连接'),
    () => void settings.testConnection(), busy, 'btn sm'), submit))
  const result = settings.connectionResult
  if (result) form.append(h('div', { class: 'connection-result', attrs: { role: 'status' } },
    result.ok ? h('span', { class: 'hint', text: result.text }) : inlineNotice(result.text, t('连接测试失败'))))
  if (s.settingsError) form.append(inlineNotice(s.settingsError, t('账号操作失败')))
  else if (s.settingsSaved) form.append(h('p', { class: 'hint', attrs: { role: 'status' }, text: t('凭证已保存，连接会自动恢复。') }))
  if (s.username || s.hasToken) form.append(logoutActions(store))
  return form
}

export function welcomeView(store: DeskState) {
  return h('section', { class: 'screen' },
    h('div', { class: 'scroll settings welcome-settings', data: { scroll: 'welcome' } },
      h('section', { class: 'settings-card welcome-card' },
        h('header', {}, h('div', { class: 'welcome-language' }, languagePicker(() => store.update(() => {}))),
          h('h2', { text: t('连接 Podpost 服务') }),
          h('p', { class: 'hint', text: t('登录后，可在设置中连接 Hindsight 知识库。') })),
        store.s.hasToken === null ? credentialsBanner(store, true) : null, accountForm(store))))
}
