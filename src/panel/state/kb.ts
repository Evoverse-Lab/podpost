import type { Bank, KbMemory, SharedCard } from '../../protocol'
import { t } from '../i18n'
import { problem } from '../bridge'
import type { DeskState, State } from './core'

const KB_PAGE_SIZE = 20

function browseState() {
  return {
    kbBank: null as Bank | null, kbQuery: '', kbResults: null as KbMemory[] | null, kbSearchBusy: false, kbSearchError: '',
    kbItems: [] as KbMemory[], kbTotal: null as number | null, kbHasMore: false,
    kbTags: [] as State['kbTags'], kbActiveTags: [] as string[], kbRange: 'all' as const, kbPage: 0,
    kbBrowseBusy: false, kbBrowseError: '', kbDoc: null as KbMemory | null, kbDocBusy: false, kbDocError: '', kbPeer: ''
  }
}

export function initialKbState() {
  return { kbBanks: [] as Bank[], kbBanksBusy: false, kbBanksError: '', kbFilter: '', ...browseState() }
}

export class KbStore {
  private generation = 0
  private browseSeq = 0
  private searchSeq = 0
  private docSeq = 0
  banksLoaded = false

  constructor(private readonly core: DeskState) {}

  get writableBanks() { return this.core.s.kbBanks.filter(bank => bank.canWrite !== false) }
  get missingWritePermissions() { return this.core.s.kbBanks.some(bank => typeof bank.canWrite !== 'boolean') }

  invalidateBanks() {
    this.generation++
    this.banksLoaded = false
    this.core.update(s => {
      Object.assign(s, initialKbState())
      if (s.assign?.source?.kind === 'kb') s.assign = null
      if (s.tab === 'kb') s.editor = null
    }, false)
  }

  refreshUnavailable() {
    const s = this.core.s
    if (s.kbDoc) {
      if (s.kbDocError || s.kbDocBusy) void this.kbOpenDoc(s.kbDoc)
    } else if (s.kbBank) {
      if (s.kbSearchError || s.kbSearchBusy) void this.kbSearch()
      else if (s.kbBrowseError || !s.kbItems.length) void this.kbPage()
    } else if (s.kbBanksError || !s.kbBanks.length) {
      // A fetch that started before the connection recovered can still fail.
      this.generation++
      s.kbBanksBusy = false
      void this.kbLoadBanks()
    }
  }

  async kbLoadBanks(): Promise<void> {
    if (!this.core.session.supports('knowledge') || this.core.s.kbBanksBusy) return
    const generation = this.generation
    this.core.update(s => { s.kbBanksBusy = true; s.kbBanksError = '' })
    try {
      const { banks } = await this.core.request<{ banks: Bank[] }>('kb.banks')
      if (generation !== this.generation) return
      this.banksLoaded = true
      this.core.update(s => { s.kbBanks = banks })
    } catch (error) {
      if (generation === this.generation) this.core.update(s => { s.kbBanksError = problem(error) })
    } finally {
      if (generation === this.generation) this.core.update(s => { s.kbBanksBusy = false })
    }
  }

  kbOpenBank(bank: Bank | null): void {
    this.browseSeq++
    this.searchSeq++
    this.docSeq++
    this.core.update(s => { Object.assign(s, browseState()); s.kbBank = bank })
    if (bank) void this.kbPage()
  }

  private kbRangeStart(range: State['kbRange']): string | undefined {
    if (range === 'all') return undefined
    const date = new Date(Date.now() - Number(range) * 86_400_000)
    const pad = (value: number) => String(value).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  }

  async kbPage(): Promise<void> {
    const { kbBank: bank, kbPage, kbRange, kbActiveTags: tags } = this.core.s
    if (!this.core.session.supports('knowledge') || !bank) return
    const generation = this.generation, seq = ++this.browseSeq
    const valid = () => generation === this.generation && seq === this.browseSeq
    this.core.update(s => { s.kbBrowseBusy = true; s.kbBrowseError = '' })
    try {
      const result = await this.core.request<{
        items: KbMemory[]; total: number | null; hasMore: boolean; tags: State['kbTags']
      }>('kb.page', {
        bank: bank.id, offset: kbPage * KB_PAGE_SIZE, limit: KB_PAGE_SIZE,
        tags: tags.length ? tags : undefined, start: this.kbRangeStart(kbRange)
      })
      if (valid()) this.core.update(s => {
        s.kbItems = result.items
        s.kbTotal = result.total
        s.kbHasMore = result.hasMore
        s.kbTags = result.tags
      })
    } catch (error) {
      if (valid()) this.core.update(s => { s.kbBrowseError = problem(error) })
    } finally {
      if (valid()) this.core.update(s => { s.kbBrowseBusy = false })
    }
  }

  kbToggleTag(tag: string): void {
    this.core.update(s => {
      s.kbActiveTags = s.kbActiveTags.includes(tag) ? s.kbActiveTags.filter(item => item !== tag) : [...s.kbActiveTags, tag]
      s.kbPage = 0
    })
    void this.kbPage()
  }

  kbSetRange(range: State['kbRange']): void {
    this.core.update(s => { s.kbRange = range; s.kbPage = 0 })
    void this.kbPage()
  }

  kbSetPage(page: number): void {
    if (page < 0) return
    this.core.update(s => { s.kbPage = page })
    void this.kbPage()
  }

  async kbSearch(): Promise<void> {
    const { kbQuery, kbBank } = this.core.s
    const query = kbQuery.trim()
    if (!this.core.session.supports('knowledge') || !query || !kbBank) return
    const generation = this.generation, seq = ++this.searchSeq
    const valid = () => generation === this.generation && seq === this.searchSeq
    this.core.update(s => { s.kbSearchBusy = true; s.kbSearchError = ''; s.kbResults = null })
    try {
      const { items } = await this.core.request<{ items: KbMemory[] }>('kb.search', { query, bank: kbBank.id })
      if (valid()) this.core.update(s => { s.kbResults = items })
    } catch (error) {
      if (valid()) this.core.update(s => { s.kbSearchError = problem(error) })
    } finally {
      if (valid()) this.core.update(s => { s.kbSearchBusy = false })
    }
  }

  kbClearSearch(): void {
    this.searchSeq++
    this.core.update(s => { s.kbQuery = ''; s.kbResults = null; s.kbSearchBusy = false; s.kbSearchError = '' })
  }

  async kbOpenDoc(item: KbMemory): Promise<void> {
    if (!this.core.session.supports('knowledge') || item.hasDocument === false) return
    const generation = this.generation, seq = ++this.docSeq
    const valid = () => generation === this.generation && seq === this.docSeq
    this.core.update(s => { s.kbDoc = { ...item, content: undefined }; s.kbDocBusy = true; s.kbDocError = '' })
    try {
      const { memory } = await this.core.request<{ memory: KbMemory | null }>('kb.get', { bank: item.bank, id: item.id })
      if (valid()) this.core.update(s => {
        if (memory) s.kbDoc = memory
        else s.kbDocError = t('文档已不可用')
      })
    } catch (error) {
      if (valid()) this.core.update(s => { s.kbDocError = problem(error) })
    } finally {
      if (valid()) this.core.update(s => { s.kbDocBusy = false })
    }
  }

  kbCloseDoc(): void {
    this.docSeq++
    this.core.update(s => { s.kbDoc = null; s.kbDocBusy = false; s.kbDocError = '' })
  }

  get readyDocument() {
    const { kbDoc, kbDocBusy, kbDocError } = this.core.s
    return !kbDocBusy && !kbDocError && kbDoc?.content?.trim() ? kbDoc : undefined
  }

  private kbDocCard(doc: KbMemory): SharedCard {
    return { kind: 'info', title: doc.title, content: doc.content!, tags: [`kb:${doc.bank}`, ...doc.tags.filter(tag => !tag.startsWith('kb:'))] }
  }

  kbSend(peer: string): void {
    const doc = this.readyDocument
    if (doc && peer) this.core.review.startCard(peer, { card: this.kbDocCard(doc), preview: true })
  }

  kbAssign(): void {
    const doc = this.readyDocument
    if (!doc) return
    const { kbBank, kbBanks } = this.core.s
    const bankName = kbBanks.find(item => item.id === doc.bank)?.name
      || (kbBank?.id === doc.bank ? kbBank.name : '') || doc.bank
    this.core.orca.startAssign('', { source: {
      kind: 'kb',
      kbSource: { bankId: doc.bank, bankName, docId: doc.id, docTitle: doc.title },
      card: this.kbDocCard(doc)
    } })
  }
}
