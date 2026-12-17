import { t } from '../i18n'
import { h } from '../dom'
import { agentIcon } from '../agent-icon'
import type { AgentSelection } from '../state/agent-selection'

export function agentPicker(selection: AgentSelection, disabled: boolean) {
  const result = selection.result
  const field = h('div', { class: 'field installed-picker' }, h('label', { text: t('Agent 类型') }))
  const choices = h('div', { class: 'installed-list', attrs: { role: 'group', 'aria-label': t('已安装 Agent') } })
  for (const agent of result?.agents ?? []) choices.append(h('button', { class: 'installed-agent',
    attrs: { type: 'button', disabled, 'aria-pressed': String(agent.id === selection.value) }, data: { focus: 'installed:' + agent.id },
    on: { click: () => selection.select(agent.id) } }, agentIcon(agent.id), h('span', { text: agent.name })))
  if (choices.childElementCount) field.append(choices)
  if (!selection.value) field.append(h('small', { class: 'muted', text: !result ? t('正在读取已安装 Agent…') :
    result.agents.length ? t('请选择 Agent') : t('当前目标没有可用的 Agent') }))
  if (result && (result.stale || result.error || !result.agents.length)) field.append(h('div', { class: 'agent-retry' },
    h('span', { attrs: { title: result.error }, text: result.stale ? t('列表可能已过期，正在使用缓存') : result.error || t('未发现已安装 Agent') }),
    h('button', { class: 'btn sm ghost', text: t('重试'), attrs: { disabled }, on: { click: () => selection.retry() } })))
  return field
}
