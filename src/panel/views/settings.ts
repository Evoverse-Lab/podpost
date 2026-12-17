import { t } from '../i18n'
import { h, icon } from '../dom'
import { avatar } from '../pieces'
import type { AppContext } from '../types'
import { credentialsBanner, inlineNotice } from './notice'
import { button } from './participants'
import { agentSettings, orcaSettings } from './connection-settings'
import { accountForm } from './account-connection'
import { hindsightCard } from './hindsight'
import { languagePicker } from './language'

type Settings = AppContext['store']

function settingsNotices(store: Settings): HTMLElement {
  const s = store.s
  const notices = h('div', { class: 'settings-notices' })
  const credentials = credentialsBanner(store, true)
  const failed = s.messages.filter(message => message.sendState === 'failed').length
  if (credentials) notices.append(credentials)
  if (failed) notices.append(h('div', { class: 'inline-notice settings-alert' },
    icon('bell', 13), h('span', { class: 'grow', text: failed + t(' 条消息尚未落库') }),
    button(t('到消息页'), () => store.session.choose('chat'), false, 'btn sm ghost')))
  if (s.accountSyncError) notices.append(h('div', { class: 'inline-notice' },
    h('details', {}, h('summary', { text: t('内置 MCP 同步失败') }), h('div', { class: 'notice-detail', text: s.accountSyncError }))))
  if (s.tokenStore === 'plaintext') notices.append(inlineNotice(
    t('旧版令牌仍以明文保存在插件数据目录。启用系统钥匙串后将自动迁移。'), t('旧版令牌仍以明文保存')
  ))
  return notices
}

function accountCard(store: Settings): HTMLElement {
  const { s, settings } = store
  const online = s.ws === 'connected'
  const connecting = s.ws === 'connecting'
  const canReconnect = !!s.username && s.hasToken === true
  return h('section', { class: 'settings-card settings-account' },
    h('h3', { text: t('账号与连接') }),
    h('div', { class: 'settings-account-row' },
      s.username ? avatar(s.username, 'sm', s.avatars[s.username] ?? undefined) : null,
      h('div', { class: 'settings-account-info grow' }, h('strong', { text: s.username || t('未登录') }),
        h('span', { class: 'settings-connection' }, h('i', { class: 'dot ' + (online ? 'ok' : connecting ? 'warn' : 'off') }),
          online ? t('已连接') : connecting ? t('连接中') : t('未连接'))),
      canReconnect ? h('div', { class: 'settings-account-actions' },
        button(t('重连'), () => void settings.reconnect(), settings.connectionBusy, 'btn sm ghost'),
        h('button', { class: 'btn sm ghost', attrs: { 'aria-expanded': String(settings.credentialsOpen),
          'aria-controls': settings.credentialsOpen ? 'settings-credentials' : undefined, disabled: settings.connectionBusy, 'data-focus': 'edit-credentials' },
          on: { click: () => {
            settings.editCredentials()
            if (settings.credentialsOpen) document.getElementById('settings-name')?.focus()
          } } }, settings.credentialsOpen ? t('收起') : t('更新凭据'))) : null),
    h('div', { class: 'settings-endpoint' },
      s.serverUrl ? h('small', { class: 'settings-server', text: s.serverUrl }) : null),
    settings.credentialsOpen ? accountForm(store) : null)
}

function preference(label: string, hint: string, checked: boolean, change: (value: boolean) => void, disabled: boolean, id?: string) {
  const input = h('input', { class: 'settings-switch', attrs: {
    type: 'checkbox', role: 'switch', checked, disabled, 'aria-label': label, 'data-focus': 'switch:' + label
  } })
  input.addEventListener('change', () => change(input.checked))
  return h('div', { class: 'settings-pref', attrs: { id, tabindex: id ? -1 : undefined }, data: { focus: id } },
    h('label', {}, h('span', {}, h('strong', { text: label }), h('small', { text: hint })), input))
}

function preferences(store: Settings): HTMLElement | null {
  const { s, settings, rooms } = store
  if (!s.username) return null
  return h('section', { class: 'settings-card settings-preferences' },
    h('h3', { text: t('偏好设置') }),
    rooms.enabled && store.session.supports('botTriggers') ? preference(t('群里 @我的 Bot 自动触发'), t('默认作用于新入群 Bot，关闭后需手动放行'),
      rooms.autoTrigger === true, value => void rooms.run(() => rooms.settings(value)), rooms.autoTrigger === null || rooms.busy, 'bot-default') : null,
    preference(t('向发卡人显示处理状态'), t('关闭后仅显示已收到、已处理或已完成'),
      settings.details !== false, value => void settings.statusDetails(value), settings.detailsBusy || settings.details === null),
    preference(t('系统通知'), t('关闭后仅更新未读徽标'),
      settings.systemNotifications !== false, value => void settings.setSystemNotifications(value), settings.notifyBusy))
}

function settingsLink(label: string, detail: string, run: () => void, glyph: 'bot' | 'settings') {
  return h('button', { class: 'settings-link', attrs: { 'aria-label': label },
    data: { focus: 'settings:' + label }, on: { click: run } },
    h('span', { class: 'settings-glyph' }, icon(glyph, 15)),
    h('span', { class: 'grow' }, h('strong', { text: label }), h('small', { text: detail })), icon('forward', 13))
}

export function settingsView(ctx: AppContext): HTMLElement {
  const { store } = ctx, { settings, s } = store
  if (settings.page === 'agent') return agentSettings(ctx)
  if (settings.page === 'orca') return orcaSettings(ctx)
  const orca = settings.orca
  const orcaStatus = orca ? (orca.cli.found ? t('可用') + (orca.identity ? ' · ' + orca.identity.name : '') : t('未找到')) : t('读取配置')
  return h('section', { class: 'screen' },
    h('header', { class: 'settings-title' }, h('h2', { text: t('设置') }), languagePicker(() => ctx.render())),
    h('div', { class: 'scroll settings', data: { scroll: 'settings' } },
      settingsNotices(store),
      accountCard(store),
      hindsightCard(store),
      h('button', { class: 'review-link', attrs: { 'aria-label': t('待审批') },
        on: { click: () => { store.ui.reviewing = true; ctx.render(); void store.review.loadWork() } } },
        icon('todo', 16), h('strong', { class: 'grow', text: t('待审批') }),
        h('span', { class: 'directory-count', text: String(s.work.drafts.length) }), icon('forward', 13)),
      preferences(store),
      h('section', { class: 'settings-card settings-access' },
        h('h3', { text: t('高级与接入') }),
        settingsLink(t('Agent 与内置 MCP'), store.mcp.summary, () => settings.open('agent'), 'bot'),
        settingsLink(t('Orca CLI 与身份终端'), orcaStatus, () => settings.open('orca'), 'settings')),
      h('footer', { class: 'settings-footer', text: t('Podpost · 鲸语') })
    ))
}
