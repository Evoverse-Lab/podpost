'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { parseArgs } = require('../lib/args')
const { EXIT, PodpostError } = require('../lib/errors')

function rejects(argv, fragment) {
  assert.throws(
    () => parseArgs(argv),
    (error) => error instanceof PodpostError && error.exitCode === EXIT.usage && (!fragment || error.message.includes(fragment))
  )
}

test('inbox parses limit and --json', () => {
  assert.deepEqual(parseArgs(['inbox', '--limit', '5', '--json']), {
    command: 'inbox',
    values: { limit: 5 },
    flags: { json: true }
  })
  assert.deepEqual(parseArgs(['inbox']), { command: 'inbox', values: {}, flags: { json: false } })
})

test('reply collects repeated files and boolean flags', () => {
  assert.deepEqual(parseArgs(['reply', 'card-1', '--text', 'done', '--file', 'a.txt', '--file=b.txt', '--no-status']), {
    command: 'reply',
    id: 'card-1',
    values: { text: 'done', file: ['a.txt', 'b.txt'] },
    flags: { noStatus: true, json: false }
  })
})

test('send accepts repeated tags and --key=value', () => {
  assert.deepEqual(parseArgs(['send', '--to=chen', '--kind', 'todo', '--title', 'T', '--tag', 'a', '--tag=b']), {
    command: 'send',
    values: { to: 'chen', kind: 'todo', title: 'T', tag: ['a', 'b'] },
    flags: { json: false }
  })
})

test('status and handled parse their flags', () => {
  assert.deepEqual(parseArgs(['status', 'card-1', '--state', 'working', '--note', '看一下']), {
    command: 'status',
    id: 'card-1',
    values: { state: 'working', note: '看一下' },
    flags: { json: false }
  })
  assert.deepEqual(parseArgs(['handled', 'card-1', '--undo']), {
    command: 'handled',
    id: 'card-1',
    values: {},
    flags: { undo: true, json: false }
  })
})

test('help is recognised without a command or through --help', () => {
  assert.deepEqual(parseArgs([]), { command: 'help' })
  assert.deepEqual(parseArgs(['--help']), { command: 'help' })
  assert.deepEqual(parseArgs(['inbox', '--help']), { command: 'help' })
})

test('usage errors exit 2', () => {
  rejects(['bogus'], '未知命令')
  rejects(['inbox', '--limit', 'nope'], '正整数')
  rejects(['inbox', '--limit', '0'], '正整数')
  rejects(['inbox', '--wat'], '未知参数')
  rejects(['claim'], '需要参数')
  rejects(['claim', 'a', 'b'], '需要参数')
  rejects(['inbox', 'extra'], '不接受位置参数')
  rejects(['status', 'card-1'], '缺少 --state')
  rejects(['send', '--to', 'chen', '--kind', 'todo'], '缺少 --title')
  rejects(['send', '--to', 'chen', '--kind', 'todo', '--title', 'T', '--file'], '需要一个值')
  rejects(['reply', 'card-1', '--no-status=yes'], '不接受取值')
  rejects(['reply', 'card-1', '--text', 'a', '--text', 'b'], '只能给出一次')
})
