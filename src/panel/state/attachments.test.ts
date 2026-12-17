import { assert, test } from 'orca/testing'
import { STYLES } from '../styles'
import { DeskState } from './core'

const stylesheet = () => new File([STYLES], 'panel.css', { type: 'text/css' })

function composer() {
  const calls: string[] = []
  const store = new DeskState({
    async request(name) { calls.push(name) },
    on() { throw new Error('unexpected subscription') }
  }, () => {})
  store.update(s => { s.ws = 'connected' })
  return { chat: store.chat, calls }
}

test('a send during preparation cannot send the caption separately from its attachments', async () => {
  const { chat, calls } = composer()
  chat.type('peer', '正文')
  const pending = chat.attachments.add('peer', [stylesheet()])
  await chat.send('peer')
  assert.deepEqual(calls, [])
  await pending
  assert.equal(chat.attachments.preparing('peer'), false)
  await chat.send('peer')
  assert.equal(calls[0], 'attachment.stage')
  assert.equal(calls.at(-1), 'message.send')
})

test('an invalid file reports its validation error without blocking the next input', async () => {
  const { chat } = composer()
  const invalid = chat.attachments.add('peer', [new File([], 'empty')])
  const next = chat.attachments.add('peer', [stylesheet()])
  await assert.rejects(invalid, /文件不能为空/)
  await next
  assert.deepEqual(chat.attachments.selection('peer')?.items.map(item => item.spec.name), ['panel.css'])
})

test('switching accounts discards preparations for the previous draft', async () => {
  const { chat } = composer()
  const pending = chat.attachments.add('peer', [stylesheet()])
  chat.invalidate()
  await pending
  assert.equal(chat.attachments.preparing('peer'), false)
  assert.equal(chat.attachments.selection('peer'), undefined)
})

test('adding a fifth attachment keeps all four prepared files intact', async () => {
  const { chat } = composer()
  await chat.attachments.add('peer', Array.from({ length: 4 }, stylesheet))
  const selection = chat.attachments.selection('peer')
  assert.equal(selection?.items.length, 4)
  await assert.rejects(chat.attachments.add('peer', [stylesheet()]), /最多 4 个附件/)
  assert.equal(chat.attachments.selection('peer'), selection)
})
