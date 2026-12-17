import { english } from './i18n-en'

export type Locale = 'zh' | 'en'
export const LOCALE_KEY = 'podpost:locale'
let locale: Locale = 'zh'

function supported(value: string | null | undefined): Locale | undefined {
  const language = value?.toLowerCase().split(/[-_]/)[0]
  return language === 'zh' || language === 'en' ? language : undefined
}

export function resolveLocale(search: string, override?: string, saved?: string | null): Locale {
  return supported(new URLSearchParams(search).get('lang')) ?? supported(saved) ?? supported(override) ?? 'zh'
}

export function initLocale(override?: string) {
  let saved: string | null = null
  try { saved = globalThis.localStorage?.getItem(LOCALE_KEY) ?? null } catch { /* Storage may be disabled in a frame. */ }
  locale = resolveLocale(globalThis.location?.search ?? '', override, saved)
  updateDocumentLanguage()
}

export function getLocale() { return locale }

export function setLocale(value: Locale) {
  locale = value
  try { globalThis.localStorage?.setItem(LOCALE_KEY, value) } catch { /* This session can still use the selection. */ }
  updateDocumentLanguage()
}

function updateDocumentLanguage() {
  if (typeof document !== 'undefined') document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en'
}

export function t(source: string, ...values: unknown[]): string {
  const message = locale === 'en' && Object.hasOwn(english, source) ? english[source]! : source
  return values.length ? message.replace(/\{(\d+)\}/g, (_slot, index) => String(values[Number(index)])) : message
}

export function handledAction(handled: boolean): string {
  return handled ? t('撤销已处理') : locale === 'en' ? 'Mark Handled' : '已处理'
}
