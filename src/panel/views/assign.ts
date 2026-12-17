import { t } from '../i18n'
// 指派 Agent: pick a bot, a workspace (starts a worker) or a live terminal in the Orca
// hierarchy, then describe the task.
import type { SharedCard } from '../../protocol'
import { inlineNotice } from './notice'
import { h, icon } from '../dom'
import { agentTarget, modeOptions } from '../handoff'
import { agentPicker } from './agent-picker'
import { callout, cardView } from '../pieces'
import type { Assign, AssignTarget } from '../state'
import { rowHost } from '../tree'
import type { AppContext } from '../types'
import { newAgentTarget, treeView, type TreePick } from './tree'

function picker(
  label: string,
  value: string,
  options: { value: string; label: string }[],
  onChange: (value: string) => void,
  disabled: boolean
): HTMLElement {
  const select = h('select', { class: 'select', attrs: { 'aria-label': label, disabled } })
  for (const option of options) select.append(h('option', { attrs: { value: option.value }, text: option.label }))
  select.value = value
  select.addEventListener('change', () => onChange(select.value))
  return h('div', { class: 'field' }, h('label', { text: label }), select)
}

/** What the form will do when the person presses 开始处理. */
function targetLine(ctx: AppContext, target: AssignTarget | undefined): HTMLElement {
  if (!target) {
    return h('div', { class: 'target-line empty-target' }, icon('bot', 13), h('span', { text: t('在上面选一个 bot 或工作区') }))
  }
  if (target.kind === 'agent') {
    const direct = !!target.handle
    return h(
      'div',
      { class: 'target-line' },
      icon(direct ? 'bot' : 'play', 13),
      h('span', {
        class: 'grow',
        text: direct
          ? t("交给已有 agent「{0}」（{1}）。", target.agent, target.workspaceName)
          : t("这个 agent 会话无法直接接收，会在「{0}」新起 worker。", target.workspaceName)
      }),
      h('button', { class: 'icon-btn', attrs: { title: t('取消选择'), 'aria-label': t('取消选择') }, on: { click: () => ctx.store.orca.updateAssign({ target: undefined }) } }, icon('close', 12))
    )
  }
  if (target.kind === 'bot') {
    const chat = target.chat
    return h(
      'div',
      { class: 'target-line' },
      icon('bot', 13),
      h('span', {
        class: 'grow',
        text: chat
          ? t("交给 bot「{0}」的已有会话「{1}」，卡片会发到这个会话。", target.bot, target.chatTitle ?? chat)
          : t("交给 bot「{0}」，卡片会发到它的主对话；选一个别的会话可投到那里。", target.bot)
      }),
      h('button', { class: 'icon-btn', attrs: { title: t('取消选择'), 'aria-label': t('取消选择') }, on: { click: () => ctx.store.orca.updateAssign({ target: undefined }) } }, icon('close', 12))
    )
  }
  return h(
    'div',
    { class: 'target-line' },
    icon('play', 13),
    h('span', { class: 'grow', text: t("在「{0}」起一个受 Orca 编排的 worker。", target.name) }),
    h('button', { class: 'icon-btn', attrs: { title: t('取消选择'), 'aria-label': t('取消选择') }, on: { click: () => ctx.store.orca.updateAssign({ target: undefined }) } }, icon('close', 12))
  )
}

/** The card this form would hand out: the attached one, or the prompt as a todo card. */
function formCard(ctx: AppContext, form: Assign): SharedCard {
  return ctx.store.orca.assignCard(form)
}

export function assignView(ctx: AppContext): HTMLElement {
  const { store } = ctx
  const form = store.s.assign!
  const s = store.s
  const model = store.orca.treeModel()
  const ready = store.orca.assignReady(form)
  const mode = store.orca.assignMode(form)
  const document = form.source?.kind === 'kb' ? form.source : undefined
  const destination = store.orca.assignDestination(form.to)

  const screen = h('section', { class: 'screen' })
  screen.append(
    h(
      'div',
      { class: 'toolbar' },
      h(
        'button',
        { class: 'icon-btn', attrs: { title: t('返回对话'), 'aria-label': t('返回'), 'data-drop': 'nav:back', 'data-drop-label': t('→ 返回上一页') }, on: { click: () => store.orca.cancelAssign() } },
        icon('back', 16)
      ),
      h('div', { class: 'titles grow' }, h('strong', { text: t('请 Agent 帮忙') }), h('span', { text: document ? t("知识库 · {0}", document.kbSource.bankName) : t("对话 · {0}", destination) })),
      h(
        'button',
        {
          class: 'icon-btn',
          attrs: { title: t('刷新 Orca 层级'), 'aria-label': t('刷新 Orca 层级'), disabled: s.treeBusy },
          on: { click: () => void store.orca.loadTree(true) }
        },
        icon('refresh', 15)
      )
    )
  )

  const body = h('div', { class: 'scroll pad', attrs: { 'data-scroll': 'assign' } })
  body.append(document ? callout('accent', t('阅读知识库文档'), h('span', { text: document.card.title })) : mode === 'context'
    ? callout('accent', t('只当上下文'), h('span', { text: t('仅提供背景资料，投递后卡片会标为已处理。') }))
    : callout(
      'accent',
      form.autoSend ? t("完成后自动发回给 {0}", destination) : t('完成后进入待审批'),
      h('span', {
        text: form.autoSend
          ? t('Agent 会把结果卡片直接发到这段对话。')
          : t('结果先放进待审批，由你审阅后再发给对方。')
      })
    )
  )

  // The hierarchy is the only target picker: bot, workspace, or a live terminal.
  const tree = h('div', { class: 'field tree-field' }, h('label', { text: t('交给谁') }))
  tree.append(
    treeView(ctx, {
      mode: 'assign',
      model: model ?? { rows: [], bots: [], workspaces: [], agents: [], projects: [], chats: [] },
      selected: form.target,
      refreshing: s.treeBusy,
      onToggle: (key) => store.orca.toggleProject(key),
      onRefresh: () => void store.orca.loadTree(true),
      onPick: (pick: TreePick) => {
        if (pick.kind === 'bot') {
          store.orca.updateAssign({ target: { kind: 'bot', bot: pick.bot.name, host: pick.bot.host } })
          return
        }
        if (pick.kind === 'chat') {
          store.orca.updateAssign({
            target: { kind: 'bot', bot: pick.bot.name, host: pick.bot.host, chat: pick.chat.id, chatTitle: pick.chat.title }
          })
          return
        }
        if (pick.kind === 'workspace') {
          store.orca.updateAssign({
            target: { kind: 'workspace', selector: pick.entry.workspace.selector, name: pick.entry.workspace.name, host: rowHost(pick.entry.workspace, pick.entry.bot) }
          })
          return
        }
        // Every agent row is a target: by handle when it has one, otherwise its workspace
        // starts a worker. The workspace's host decides which machine that is.
        store.orca.updateAssign({
          target: agentTarget(pick.entry)
        })
      }
    })
  )
  body.append(tree)
  body.append(targetLine(ctx, form.target))
  if (form.agents.scope) body.append(agentPicker(form.agents, form.busy))
  if (!document) body.append(
    newAgentTarget('assign', () => {
      if (!ctx.store.orca.assignNote(form)) {
        ctx.toast(t('这段对话还没有内容，写一句说明再交出去'), 'error')
        return
      }
      ctx.openWorkerPicker({
        card: formCard(ctx, form),
        threadId: form.to,
        messageId: store.orca.assignCardId(form)
      })
    })
  )

  const fallback = store.orca.assignFallback(form)
  const emptyHint = t('这段对话还没有内容，写一句说明再交出去')
  const prompt = h('textarea', {
    class: 'textarea',
    attrs: { rows: '5', placeholder: mode === 'context' ? t('附言（选填）') : fallback || emptyHint, 'aria-label': t('任务说明（选填）'), disabled: form.busy, 'data-focus': 'assign-prompt' }
  })
  prompt.value = form.prompt
  prompt.addEventListener('input', () => store.orca.updateAssign({ prompt: prompt.value }))
  const promptField = h('div', { class: 'field' }, h('label', { text: t('任务说明（选填）') }), prompt)
  if (!form.prompt.trim() && !fallback) promptField.append(h('span', { class: 'tiny muted', text: emptyHint }))
  body.append(promptField)

  if (!document) body.append(picker(t('交接模式'), mode, modeOptions(), value => {
    store.orca.updateAssign({ mode: value === 'context' ? 'context' : 'process' })
  }, form.busy))
  const autoSend = h('input', {
    attrs: { type: 'checkbox', checked: form.autoSend, disabled: form.busy, 'aria-label': t("完成后自动发回给 {0}", destination) }
  })
  autoSend.addEventListener('change', () => store.orca.updateAssign({ autoSend: autoSend.checked }))
  if (!document && mode === 'process') body.append(
    h('label', { class: 'check' }, autoSend, h('span', { text: t("完成后自动发回给 {0}", destination) }))
  )

  if (document) {
    const share = h('input', { attrs: { type: 'checkbox', checked: form.autoSend, disabled: form.busy,
      'aria-label': t('完成后把结果发给同事'), 'data-focus-key': 'kb-share-result' } })
    share.addEventListener('change', () => store.orca.updateAssign({ autoSend: share.checked }))
    const peers = s.peers.filter(peer => peer !== s.username)
    body.append(h('label', { class: 'check' }, share, t('完成后把结果发给同事')))
    if (form.autoSend) body.append(picker(t('收件同事'), form.to, [
      { value: '', label: peers.length ? t('请选择收件同事') : t('暂无同事') },
      ...peers.map(peer => ({ value: peer, label: peer }))
    ], to => store.orca.updateAssign({ to }), form.busy))
  }

  if (document || form.card) {
    const card = document?.card ?? form.card!
    body.append(
      h(
        'div',
        { class: 'field' },
        h('label', { text: document ? t('文档全文') : t('附带卡片') }),
        cardView(ctx, card, { compact: true }),
        document ? null : h(
          'div',
          { class: 'row' },
          h(
            'button',
            {
              class: 'btn sm ghost',
              attrs: { disabled: form.busy },
              on: { click: () => store.orca.updateAssign({ card: undefined, cardId: undefined }) }
            },
            icon('close', 12),
            t('移除')
          )
        )
      )
    )
  }

  if (form.error) body.append(inlineNotice(form.error, t('任务提交未确认')))
  screen.append(body)

  const footer = h('div', { class: 'sticky-actions' })
  footer.append(
    h('button', { class: 'btn', attrs: { disabled: form.busy }, on: { click: () => store.orca.cancelAssign() } }, t('取消')),
    h(
      'button',
      {
        class: 'btn primary',
        attrs: { disabled: form.busy || !ready },
        on: { click: () => void store.orca.submitAssign() }
      },
      icon('play', 13),
      form.busy ? t('正在提交…') : document ? t('交给 Agent') : mode === 'context' ? t('交出上下文') : t('开始处理')
    )
  )
  screen.append(footer)
  return screen
}
