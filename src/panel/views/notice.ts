import { t } from '../i18n'
import { credentialNotice } from '../../protocol'
import { CLIENT_VERSION_FALLBACK, evaluateVersionPolicy } from '../../version-policy'
import { h, icon } from '../dom'
import type { DeskState } from '../state/core'
import type { AppContext } from '../types'

export function upgradeBanner(ctx: AppContext): HTMLElement | null {
  const { s, session } = ctx.store
  const status = evaluateVersionPolicy(s.clientVersion || CLIENT_VERSION_FALLBACK, s.clientVersionPolicy)
  const requiredMsg = s.upgradeRequiredMessage
  if (!requiredMsg && status.level === 'ok') return null
  if (!requiredMsg && status.level === 'recommended' && status.targetVersion && s.upgradeDismissedVersion === status.targetVersion) {
    return null
  }
  const required = !!requiredMsg || status.level === 'required'
  const text = requiredMsg || status.message
  const downloadUrl = status.downloadUrl || s.clientVersionPolicy?.downloadUrl
  return h('div', {
    class: 'alert upgrade-banner' + (required ? ' required' : ''),
    attrs: { role: 'alert', 'data-upgrade-banner': required ? 'required' : 'recommended' }
  },
    icon('info', 13),
    h('span', { class: 'grow', text }),
    downloadUrl
      ? h('button', { class: 'btn sm primary', on: { click: () => ctx.openLink(downloadUrl) } }, t('获取更新'))
      : null,
    !required && status.targetVersion
      ? h('button', {
          class: 'icon-btn',
          attrs: { title: t('关闭'), 'aria-label': t('关闭升级提示') },
          on: { click: () => session.dismissUpgrade(status.targetVersion!) }
        }, icon('close', 12))
      : null
  )
}

export function credentialsBanner(store: DeskState, settings = false) {
  const { s, session } = store
  const notice = t(credentialNotice(s.username, s.hasToken)) ||
    (settings && s.hasToken === false ? t('请登录以连接服务器') : '')
  if (!notice) return null
  return h('div', { class: (settings ? 'inline-notice settings-alert' : 'alert') + ' credential-banner', attrs: { role: 'alert' } },
    h('div', { class: 'credential-copy' }, notice,
      s.hasToken === null && s.tokenError ? h('small', { text: s.tokenError }) : null),
    s.hasToken === null ? h('button', { class: 'btn sm', attrs: { disabled: s.tokenBusy },
      on: { click: () => void session.reloadToken() } }, s.tokenBusy ? t('读取中…') : t('重新读取'))
      : s.tab !== 'settings' ? h('button', { class: 'btn sm', on: { click: () => session.choose('settings') } }, t('前往设置')) : null)
}

export function friendlyError(raw: string, fallback: string) {
  if (/\b401\b|unauthori[sz]ed/i.test(raw)) return t('登录已过期，请到设置更新凭证')
  if (/\b403\b|forbidden|permission denied/i.test(raw)) return t('当前账号没有访问权限')
  if (/offline|network|failed to fetch|disconnected|econn|enotfound|断网|网络|连接已中断/i.test(raw)) return t('网络未连接，请稍后重试')
  return fallback
}

export function inlineNotice(raw: string, label: string, action?: HTMLElement) {
  return h('div', { class: 'inline-notice' },
    h('details', {}, h('summary', { attrs: { title: t('展开或收起详情') } }, icon('info', 13), friendlyError(raw, label)),
      h('div', { class: 'notice-detail', text: t(raw) })), action)
}
