import { t } from '../i18n'
import { inlineNotice } from './notice'
// 知识库: bank list, manual browse of one bank, and a document reader.
import type { KbMemory } from '../../protocol'
import { h, icon } from '../dom'
import { relativeTime, visibleTags } from '../format'
import { callout, emptyState, markdownBlock, skeletonRows } from '../pieces'
import type { AppContext } from '../types'

function documentRow(ctx: AppContext, item: KbMemory): HTMLElement {
  const row = h(
    item.hasDocument === false ? 'div' : 'button',
    { class: 'doc' },
    h('span', { class: 'doc-title', text: item.title }),
    item.snippet && item.snippet !== item.title ? h('span', { class: 'doc-snippet', text: item.snippet }) : null,
    h(
      'span',
      { class: 'doc-meta' },
      item.hasDocument === false ? h('span', { class: 'tag', text: t('召回片段') }) : null,
      item.at ? h('time', { class: 'nowrap', text: relativeTime(item.at) }) : null,
      ...visibleTags(item).map((tag) => h('span', { class: 'tag nowrap', text: tag }))
    )
  )
  if (item.hasDocument !== false) row.addEventListener('click', () => void ctx.store.kb.kbOpenDoc(item))
  return row
}

function bankList(ctx: AppContext): HTMLElement {
  const { store } = ctx
  const s = store.s
  const shown = s.kbFilter.trim()
    ? s.kbBanks.filter((bank) => `${bank.name} ${bank.id}`.toLowerCase().includes(s.kbFilter.trim().toLowerCase()))
    : s.kbBanks

  const screen = h('section', { class: 'screen' })
  screen.append(
    h(
      'div',
      { class: 'list-top' },
      h(
        'div',
        { class: 'list-title' },
        h('h2', { text: t('Hindsight 知识库') }),
        h(
          'button',
          { class: 'btn ghost sm', on: { click: () => void store.kb.kbLoadBanks() } },
          icon('refresh', 13),
          t('刷新')
        )
      ),
      h('label', { class: 'search' }, icon('search', 14), h('input', { attrs: { type: 'search', placeholder: t('搜索库名'), 'aria-label': t('搜索库名'), 'data-focus': 'kb-filter' } }))
    )
  )

  const list = h('div', { class: 'scroll', attrs: { 'data-scroll': 'kb' }, style: { padding: '2px 6px 14px' } })
  if (s.kbBanksBusy && !s.kbBanks.length) list.append(skeletonRows(3))
  if (s.kbBanksError) {
    list.append(
      inlineNotice(s.kbBanksError, t('知识库加载失败'),
        h('button', { class: 'btn sm', on: { click: () => void store.kb.kbLoadBanks() } }, t('重试'))
      )
    )
  }
  if (!s.kbBanksBusy && !s.kbBanksError && !s.kbBanks.length) list.append(emptyState(t('暂无 Hindsight 知识库'), t('请在 Hindsight 中创建知识库，或检查访问权限。')))

  const group = (label: string, banks: typeof shown) => {
    if (!banks.length) return null
    const section = h('div', { style: { 'margin-bottom': '8px' } }, h('div', { class: 'section-title', style: { padding: '6px 8px 2px' }, text: label }))
    for (const bank of banks) {
      const row = h(
        'button',
        { class: 'bank', attrs: { 'data-bank': bank.id, 'data-name': `${bank.name} ${bank.id}` } },
        h('span', { class: 'bank-icon' }, icon('book', 14)),
        h(
          'span',
          { class: 'grow' },
          h('span', { class: 'bank-name', text: bank.name }),
          bank.description ? h('span', { class: 'bank-desc', text: bank.description }) : null
        ),
        bank.count !== undefined ? h('span', { class: 'chip nowrap', text: String(bank.count) }) : null
      )
      row.addEventListener('click', () => store.kb.kbOpenBank(bank))
      section.append(row)
    }
    return section
  }
  list.append(group(t('知识库'), shown) ?? '')
  if (s.kbBanks.length && !shown.length) {
    list.append(emptyState(t('没有匹配的库'), t('清除搜索后再看看。')))
  }
  screen.append(list)

  const input = screen.querySelector<HTMLInputElement>('[data-focus="kb-filter"]')!
  input.value = s.kbFilter
  input.addEventListener('input', () => {
    store.update((state) => { state.kbFilter = input.value })
    const needle = input.value.trim().toLowerCase()
    for (const row of Array.from(list.querySelectorAll<HTMLElement>('[data-bank]'))) {
      row.hidden = !!needle && !(row.dataset.name ?? '').toLowerCase().includes(needle)
    }
  })
  return screen
}

export function kbSearchEnter(event: Pick<KeyboardEvent, 'key' | 'isComposing' | 'keyCode'>, composing: boolean) {
  return event.key === 'Enter' && !event.isComposing && event.keyCode !== 229 && !composing
}

function browse(ctx: AppContext): HTMLElement {
  const { store } = ctx
  const s = store.s
  const bank = s.kbBank!
  const screen = h('section', { class: 'screen' })
  screen.append(
    h(
      'div',
      { class: 'toolbar' },
      h(
        'button',
        { class: 'icon-btn', attrs: { title: t('返回知识库'), 'aria-label': t('返回'), 'data-drop': 'nav:back', 'data-drop-label': t('→ 返回知识库') }, on: { click: () => store.kb.kbOpenBank(null) } },
        icon('back', 16)
      ),
      h('div', { class: 'titles grow' }, h('strong', { text: bank.name }), bank.description ? h('span', { text: bank.description }) : h('span', { text: 'Hindsight · ' + bank.id }))
    )
  )

  const head = h('div', { class: 'list-top', style: { gap: '7px' } })
  const search = h('label', { class: 'search' }, icon('search', 14))
  const input = h('input', {
    attrs: {
      type: 'search',
      placeholder: t('在本库中语义召回…'),
      'aria-label': t('库内搜索'),
      'data-focus': 'kb-query',
      value: s.kbQuery
    }
  })
  search.append(input)
  head.append(search)
  const searchRow = h('div', { class: 'row' })
  const searchButton = h(
    'button',
    {
      class: 'btn sm',
      attrs: { 'aria-busy': s.kbSearchBusy },
      on: { click: () => void store.kb.kbSearch() }
    },
    icon('search', 13),
    s.kbSearchBusy ? t('召回中…') : t('语义召回')
  )
  searchRow.append(searchButton)
  if (s.kbResults || s.kbSearchBusy || s.kbSearchError) {
    searchRow.append(h('button', { class: 'btn sm ghost', on: { click: () => store.kb.kbClearSearch() } }, t('返回浏览')))
  }
  head.append(searchRow)
  screen.append(head)

  input.addEventListener('input', () => store.update((state) => { state.kbQuery = input.value }, false))
  let composing = false
  input.addEventListener('compositionstart', () => { composing = true })
  input.addEventListener('compositionend', () => { composing = false })
  input.addEventListener('keydown', (event) => {
    if (kbSearchEnter(event, composing)) {
      event.preventDefault()
      store.update((state) => { state.kbQuery = input.value }, false)
      void store.kb.kbSearch()
    }
  })

  const body = h('div', { class: 'scroll', attrs: { 'data-scroll': 'kb-browse:' + bank.id }, style: { padding: '0 12px 16px' } })
  if (s.kbSearchError) {
    body.append(inlineNotice(s.kbSearchError, t('搜索失败'), h('button', { class: 'btn sm', on: { click: () => void store.kb.kbSearch() } }, t('重试'))))
  }

  if (s.kbResults) {
    body.append(
      callout(
        'accent',
        t("语义召回结果 · {0} 条", s.kbResults.length),
        h('span', { class: 'tiny', text: t('按 Hindsight 相关度展示。返回浏览可查看完整文档列表。') })
      )
    )
    if (!s.kbResults.length && !s.kbSearchBusy) {
      body.append(emptyState(t('没有召回相关内容'), t('换个关键词，或返回浏览。')))
    }
    for (const item of s.kbResults) body.append(documentRow(ctx, item))
  } else {
    const modeRow = h('div', { class: 'row between wrap', style: { 'margin-bottom': '7px' } })
    modeRow.append(h('span', { class: 'chip primary', text: t('全部文档') }))
    const range = h('select', { class: 'select', style: { width: 'auto', height: '26px' }, attrs: { 'aria-label': t('时间范围') } })
    for (const option of [
      { value: 'all', label: t('全部时间') },
      { value: '7', label: t('最近 7 天') },
      { value: '30', label: t('最近 30 天') },
      { value: '90', label: t('最近 90 天') }
    ]) {
      range.append(h('option', { attrs: { value: option.value }, text: option.label }))
    }
    range.value = s.kbRange
    range.addEventListener('change', () => store.kb.kbSetRange(range.value as typeof s.kbRange))
    modeRow.append(range)
    body.append(modeRow)
    if (s.kbTags.length) {
      const chips = h('div', { class: 'tag-row' })
      for (const chip of s.kbTags) {
        const on = s.kbActiveTags.includes(chip.tag)
        chips.append(
          h(
            'button',
            {
              class: `tag-chip${on ? ' on' : ''}`,
              attrs: { 'aria-pressed': on },
              on: { click: () => store.kb.kbToggleTag(chip.tag) }
            },
            `${chip.tag} ${chip.count}`
          )
        )
      }
      body.append(chips)
    }
    body.append(
      h(
        'div',
        { class: 'row between wrap', style: { padding: '2px 0 6px' } },
        h('span', { class: 'tiny muted', text: s.kbActiveTags.length ? t("已按 {0} 筛选", s.kbActiveTags.join('、')) : t('按创建时间倒序') }),
        s.kbTotal !== null ? h('span', { class: 'tiny muted nowrap', text: t("共 {0} 条", s.kbTotal) }) : null
      )
    )
    if (s.kbBrowseError) {
      body.append(inlineNotice(s.kbBrowseError, t('加载失败'), h('button', { class: 'btn sm', on: { click: () => void store.kb.kbPage() } }, t('重试'))))
    }
    if (s.kbBrowseBusy && !s.kbItems.length) body.append(skeletonRows(3))
    if (!s.kbBrowseBusy && !s.kbItems.length && !s.kbBrowseError) {
      body.append(
        emptyState(
          s.kbActiveTags.length || s.kbRange !== 'all' ? t('这个筛选下没有文档') : t('这个库还没有文档'),
          t('换个 tag、时间范围或关键词试试。')
        )
      )
    }
    for (const item of s.kbItems) body.append(documentRow(ctx, item))
    if (s.kbItems.length) {
      const pager = h('div', { class: 'pager' })
      pager.append(
        h(
          'button',
          { class: 'btn sm', attrs: { disabled: s.kbBrowseBusy || s.kbPage === 0 }, on: { click: () => store.kb.kbSetPage(s.kbPage - 1) } },
          icon('back', 12),
          t('上一页')
        ),
        h('span', { class: 'tiny muted nowrap', text: t("第 {0} 页", s.kbPage + 1) }),
        h(
          'button',
          { class: 'btn sm', attrs: { disabled: s.kbBrowseBusy || !s.kbHasMore }, on: { click: () => store.kb.kbSetPage(s.kbPage + 1) } },
          t('下一页'),
          icon('forward', 12)
        )
      )
      body.append(pager)
    }
  }
  screen.append(body)
  return screen
}

function docView(ctx: AppContext): HTMLElement {
  const { store } = ctx
  const s = store.s
  const doc = s.kbDoc!
  const peers = s.peers
  const peer = s.kbPeer
  const ready = !!store.kb.readyDocument
  const screen = h('section', { class: 'screen' })
  screen.append(
    h(
      'div',
      { class: 'toolbar' },
      h(
        'button',
        { class: 'icon-btn', attrs: { title: t('返回文档列表'), 'aria-label': t('返回'), 'data-drop': 'nav:back', 'data-drop-label': t('→ 返回文档列表') }, on: { click: () => store.kb.kbCloseDoc() } },
        icon('back', 16)
      ),
      h('div', { class: 'titles grow' }, h('strong', { text: doc.title }), h('span', { text: `${doc.bank}${doc.at ? ` · ${relativeTime(doc.at)}` : ''}` }))
    )
  )

  const body = h('div', { class: 'scroll pad', attrs: { 'data-scroll': 'kb-doc:' + doc.bank + ':' + doc.id } })
  if (s.kbDocBusy) body.append(h('span', { class: 'tiny muted', text: t('加载全文…') }))
  if (s.kbDocError) {
    body.append(
      inlineNotice(s.kbDocError, t('加载全文失败'), h('button', { class: 'btn sm', on: { click: () => void store.kb.kbOpenDoc(doc) } }, t('重试')))
    )
  }
  if (doc.content) body.append(markdownBlock(doc.content))
  else if (!s.kbDocBusy && !s.kbDocError) body.append(h('span', { class: 'muted', text: t('（无正文）') }))
  if (doc.tags.length) {
    body.append(h('div', { class: 'tags' }, ...doc.tags.map((tag) => h('span', { class: 'tag nowrap', text: tag }))))
  }
  screen.append(body)

  const footer = h('div', { class: 'composer', style: { gap: '7px' } })
  const select = h('select', { class: 'select', attrs: { 'aria-label': t('选择同事') } })
  select.append(h('option', { attrs: { value: '' }, text: peers.length ? t('请选择同事') : t('暂无同事') }))
  for (const name of peers) select.append(h('option', { attrs: { value: name }, text: name }))
  select.value = peer
  select.addEventListener('change', () => store.update((state) => { state.kbPeer = select.value }))
  footer.append(h('div', { class: 'row wrap' },
    h('button', { class: 'btn sm', attrs: { disabled: !ready }, on: { click: () => store.kb.kbAssign() } },
      icon('bot', 13), s.kbDocBusy ? t('全文加载中…') : t('文档交接给 Agent'))))
  footer.append(h('div', { class: 'field' }, h('label', { text: t('分享给同事') }), select))
  footer.append(
    h(
      'div',
      { class: 'row wrap' },
      h(
        'button',
        { class: 'btn sm primary', attrs: { disabled: !ready || !peer || s.ws !== 'connected' }, on: { click: () => store.kb.kbSend(peer) } },
        icon('upload', 13),
        t('发给同事')
      )
    )
  )
  screen.append(footer)
  return screen
}

export function kbView(ctx: AppContext): HTMLElement {
  const s = ctx.store.s
  if (s.kbDoc) return docView(ctx)
  if (s.kbBank) return browse(ctx)
  return bankList(ctx)
}
