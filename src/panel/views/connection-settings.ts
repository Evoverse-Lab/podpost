import { t } from '../i18n'
import { agentUsageSample } from '../../agent-ui'
import { h, icon } from '../dom'
import type { AppContext } from '../types'
import { inlineNotice } from './notice'
import { button } from './participants'
import { mcpDetails, mcpSettings } from './mcp-settings'

function page(ctx: AppContext, title: string, key: string, body: HTMLElement): HTMLElement {
  return h('section', { class: 'screen' },
    h('header', { class: 'toolbar settings-subhead' },
      h('button', { class: 'icon-btn', attrs: { 'aria-label': t('返回设置'), title: t('返回设置') },
        on: { click: () => {
          ctx.store.settings.open('home')
          document.querySelector<HTMLElement>(`[data-focus="settings:${title}"]`)?.focus()
        } } }, icon('back', 16)),
      h('h2', { text: title })),
    h('div', { class: 'scroll settings settings-detail', data: { scroll: key } }, body))
}

function fact(label: string, value: string) {
  return h('div', {}, h('dt', { text: label }), h('dd', { text: value }))
}

function loadState(error: string, busy: boolean, label: string, retry: () => void) {
  return h('div', { class: 'field' },
    error ? inlineNotice(error, label) : h('span', { class: 'hint', text: busy ? t('正在读取…') : t('尚未读取') }),
    button(t('重新读取'), retry, busy, 'btn sm ghost'))
}

function copyConfig(ctx: AppContext, content: string): void {
  const failure = () => ctx.toast(t('复制失败，请手动选择这段文本'), 'error')
  if (!navigator.clipboard) { failure(); return }
  void navigator.clipboard.writeText(content).then(() => ctx.toast(t('配置已复制')), failure)
}

export function agentSettings(ctx: AppContext): HTMLElement {
  const { settings, mcp, s } = ctx.store, agent = settings.agent
  const content = mcpSettings(mcp, s.settingsBusy)
  const manual = h('div', { class: 'field' },
    h('p', { class: 'hint', text: t('手动注册时，使用 Node.js 20 或更新版本运行下方启动器。') }),
    h('dl', { class: 'settings-facts' }, fact(t('启动器'), '~/.podpost/mcp/mcp.js')))
  if (!agent) manual.append(loadState(settings.agentError, settings.agentBusy, t('Agent 设置读取失败'), () => void settings.loadAgent()))
  else {
    const sample = agentUsageSample(agent)
    manual.append(
      h('dl', { class: 'settings-facts' },
        fact(t('默认 Agent'), agent.agent), fact(t('服务器'), agent.url), fact('host', agent.host),
        agent.workspace ? fact('workspace', agent.workspace) : null),
      h('pre', { class: 'env-sample', attrs: { 'aria-label': t('agent 配置示例'), tabindex: 0 }, text: sample }),
      h('div', { class: 'row' }, button(t('复制配置'), () => copyConfig(ctx, sample))),
      h('p', { class: 'hint', text: t('内置 MCP 使用已同步的 Podpost 登录凭据。') }))
  }
  content.append(h('section', { class: 'settings-card mcp-manual' },
    mcpDetails(mcp, 'manual', t('手工配置 MCP'), manual)))
  return page(ctx, t('Agent 与内置 MCP'), 'settings-agent', content)
}

const sources = {
  setting: '手填', command: 'ORCA_CLI_COMMAND', env: 'CTX_DESK_ORCA_BIN',
  derived: '安装目录推算', app: '安装目录', common: '常见路径', path: 'PATH', missing: '未找到'
}

export function orcaSettings(ctx: AppContext): HTMLElement {
  const settings = ctx.store.settings, orca = settings.orca
  const content = h('section', { class: 'settings-card' })
  const detail = () => page(ctx, t('Orca CLI 与身份终端'), 'settings-orca', content)
  if (!orca) {
    content.append(loadState(settings.orcaError, settings.orcaBusy, t('Orca 设置读取失败'), () => void settings.loadOrca()))
    return detail()
  }

  content.append(h('dl', { class: 'settings-facts' }, fact(t('当前路径'), orca.cli.bin || t('未找到')),
    fact(t('来源'), t(sources[orca.cli.source] ?? orca.cli.source)), fact(t('状态'), orca.cli.found ? t('可用') : t('未找到'))))
  if (!orca.cli.found) content.append(inlineNotice(
    t('交给 Bot 或启动 worker 需要 Orca 命令行。请填完整路径或添加到 PATH。Windows 可在安装目录的 resources/bin 中选择 orca.exe。'), t('找不到 orca 命令')))
  if (orca.manual && !orca.manual.valid) content.append(inlineNotice(
    orca.manual.bin + '：' + t(orca.manual.reason ?? '不是 Orca 的命令行') + t('。路径已保存，可继续修改。'), t('手填路径未通过校验')))
  if (orca.skipped?.length) content.append(h('details', { class: 'settings-diagnostic' },
    h('summary', { text: t('查看已跳过的路径（') + orca.skipped.length + '）' }),
    ...orca.skipped.map(item => h('p', { text: item.bin + '：' + t(item.reason) }))))

  const bin = h('input', { class: 'input', attrs: {
    id: 'settings-orca-bin', value: settings.binInput, placeholder: t('Orca 可执行文件的完整路径'),
    'data-focus': 'settings-orca-bin', disabled: settings.orcaBusy
  } })
  bin.addEventListener('input', () => { settings.binInput = bin.value })
  content.append(h('div', { class: 'field' }, h('label', { attrs: { for: bin.id }, text: t('orca CLI 路径') }), bin,
    h('div', { class: 'row wrap' },
      button(t('保存路径'), () => void settings.saveBin(), settings.orcaBusy),
      button(settings.testBusy ? t('测试中…') : t('测试'), () => void settings.testCli(), settings.testBusy, 'btn sm ghost'))))
  if (settings.testResult) {
    const { ok, command, output } = settings.testResult
    content.append(h('details', { class: 'settings-diagnostic' },
      h('summary', { text: ok ? t('orca status 正常') : t('orca status 失败') }),
      h('code', { text: command }), h('pre', { text: output })))
  }
  if (orca.workspaces.length) {
    const select = h('select', { class: 'input', attrs: { id: 'settings-workspace', 'data-focus': 'settings-workspace' } },
      ...orca.workspaces.map(item => h('option', { attrs: { value: item.selector },
        text: item.name + (item.botHome ? t('（bot 家目录）') : '') })))
    select.value = orca.identity?.selector ?? ''
    select.addEventListener('change', () => void settings.saveWorkspace(select.value))
    content.append(h('div', { class: 'field' }, h('label', { attrs: { for: select.id }, text: t('身份终端工作区') }),
      select, h('span', { class: 'hint', text: t('默认优先使用本机 Bot 家目录，其次是文件夹和 Git 工作区。') })))
  } else content.append(inlineNotice(orca.error || t('首次提交交接时，Podpost 会在 ~/.podpost/ 下创建本地回执工作区。'), orca.error ? t('工作区读取失败') : t('尚无本机回执工作区')))
  if (settings.orcaError) content.append(inlineNotice(settings.orcaError, t('Orca 设置读取失败'),
    button(t('重新读取'), () => void settings.loadOrca(), settings.orcaBusy, 'btn sm ghost')))
  return detail()
}
