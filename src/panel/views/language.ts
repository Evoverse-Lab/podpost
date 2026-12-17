import { h } from '../dom'
import { getLocale, setLocale, t } from '../i18n'

export function languagePicker(redraw: () => void) {
  const label = t('语言')
  const select = h('select', {
    class: 'select locale-select',
    attrs: { 'aria-label': label, 'data-focus': 'panel-language' }
  }, h('option', { attrs: { value: 'zh', lang: 'zh-CN' } }, '中文'),
  h('option', { attrs: { value: 'en', lang: 'en' } }, 'English'))
  select.value = getLocale()
  select.onchange = () => {
    setLocale(select.value === 'en' ? 'en' : 'zh')
    redraw()
  }
  return h('label', { class: 'locale-picker' }, h('span', { text: label }), select)
}
