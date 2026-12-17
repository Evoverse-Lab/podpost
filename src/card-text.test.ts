// The plain-text form sent to an agent terminal.
import { assert, test } from 'orca/testing'
import { defaultHandoffMode, TERMINAL_TEXT_LIMIT, cardToTerminalText, truncateTerminalText } from './card-text'

test('a card becomes title, blank line, body and a tag line', () => {
  assert.equal(
    cardToTerminalText({ kind: 'todo', title: '  发版清单  ', content: '正文\n第二行', tags: ['发布', ' 检查 '] }),
    '发版清单\n\n正文\n第二行\n\n标签：发布, 检查'
  )
  assert.equal(cardToTerminalText({ kind: 'info', title: 'T', content: 'C', tags: [] }), 'T\n\nC')
  assert.equal(cardToTerminalText({ kind: 'info', title: '', content: '', tags: [] }), '')
})

test('oversized text is cut to the limit with a visible note', () => {
  const text = truncateTerminalText('字'.repeat(TERMINAL_TEXT_LIMIT + 500))
  assert.equal(text.length, TERMINAL_TEXT_LIMIT)
  assert(text.endsWith('…（内容过长，已截断）'))
  assert.equal(truncateTerminalText('short'), 'short')
  assert.equal(truncateTerminalText('short', 5), 'short')
  assert.equal(truncateTerminalText('x'.repeat(10), 0), '')
  // A long card hits the same limit.
  const card = cardToTerminalText({ kind: 'info', title: 'T', content: 'y'.repeat(TERMINAL_TEXT_LIMIT), tags: ['a'] })
  assert.equal(card.length, TERMINAL_TEXT_LIMIT)
  assert(card.endsWith('…（内容过长，已截断）'))
})

test('only reply cards handed to an existing agent default to context', () => {
  for (const card of [
    { title: '结果', tags: ['agent-result'] },
    { title: '失败', tags: ['handoff-failed'] },
    { title: 'Re: 接口', tags: [] }
  ]) {
    assert.equal(defaultHandoffMode(card, true), 'context')
    assert.equal(defaultHandoffMode(card, false), 'process')
  }
  assert.equal(defaultHandoffMode({ title: '接口', tags: [] }, true), 'process')
})
