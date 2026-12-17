import { assert, test } from 'orca/testing'
import { agentStateInfo, relativeTime } from './format'
import { getLocale, handledAction, resolveLocale, setLocale, t } from './i18n'
import { conversationSource } from './state/conversations'

test('defaults to Chinese and resolves URL, stored and frame languages in that order', () => {
  assert.equal(getLocale(), 'zh')
  assert.equal(resolveLocale(''), 'zh')
  assert.equal(resolveLocale('?lang=en-US', 'zh', 'zh'), 'en')
  assert.equal(resolveLocale('?lang=unsupported', 'zh-CN', 'en'), 'en')
  assert.equal(resolveLocale('', 'EN-gb', 'unsupported'), 'en')
  assert.equal(resolveLocale('', 'fr', null), 'zh')
})

test('label lookups and formatted values follow the current locale', () => {
  const dm = { key: 'dm:alice', name: 'alice', at: 0, preview: '', unread: 0, hasCard: false, pending: false }
  try {
    assert.equal(agentStateInfo('working').label, '处理中')
    setLocale('en')
    assert.equal(t('知识库'), 'Knowledge')
    assert.equal(t('把《{0}》交给「{1}」（{2}）？', '验收记录', 'reviewer', 'Core'), 'Hand off “验收记录” to “reviewer” (Core)?')
    assert.equal(conversationSource(dm), 'DM')
    assert.equal(agentStateInfo('working').label, 'Working')
    assert.equal(relativeTime(1_000, 121_000), '2 min ago')
    assert.equal(handledAction(false), 'Mark Handled')
    assert.equal(t('external diagnostic'), 'external diagnostic')
  } finally {
    setLocale('zh')
  }
  assert.equal(conversationSource(dm), '私聊')
})
