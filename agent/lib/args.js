'use strict'

const { usageError } = require('./errors')

// One precise schema per command: which positionals, which value flags, which
// booleans and which flags may repeat. Anything else is a usage error (exit 2).
const COMMANDS = {
  inbox: { positional: 0, values: { limit: 'int', 'include-rooms': 'bool' } },
  claim: { positional: 1 },
  release: { positional: 1 },
  status: { positional: 1, values: { state: 'string', note: 'string' }, required: ['state'] },
  handled: { positional: 1, booleans: ['undo'] },
  reply: { positional: 1, values: { text: 'string', 'text-file': 'string', 'idempotency-key': 'string' }, booleans: ['no-status'], repeat: ['file'] },
  send: {
    positional: 0,
    values: { to: 'string', kind: 'string', title: 'string', content: 'string', 'content-file': 'string', 'idempotency-key': 'string' },
    repeat: ['tag', 'file'],
    required: ['kind', 'title']
  },
  rooms: { positional: 0, values: { 'room-type': 'string', cursor: 'string', limit: 'int' }, booleans: ['unread-only'] },
  'room-messages': { positional: 0, values: { 'after-seq': 'seq', 'before-seq': 'seq', limit: 'int' }, required: ['room-id'] },
  'room-manage': { positional: 0, values: { action: 'string', name: 'string', usernames: 'json', username: 'string', bots: 'json' }, required: ['action'] },
  'card-close': { positional: 1, booleans: ['reopen'], required: ['room-id'] },
  whoami: { positional: 0 },
  doctor: { positional: 0 },
  panel: { positional: 0, values: { port: 'int' }, booleans: ['no-open', 'stop', 'status', 'foreground'] },
  't3code-mcp': { positional: 0, optionalPositional: true, values: { consent: 'string', 't3-dir': 'string' }, repeat: ['target'], booleans: ['preview', 'install', 'uninstall'] }
}

for (const command of ['inbox', 'claim', 'release', 'status', 'handled', 'reply', 'send', 'room-messages', 'room-manage', 'card-close']) {
  COMMANDS[command].values = { ...COMMANDS[command].values, 'room-id': 'string' }
}
Object.assign(COMMANDS.send.values, { 'to-list': 'json', assignees: 'json', mentions: 'json' })

const camel = (name) => name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())

function parseArgs(argv) {
  const [command, ...rest] = argv
  if (!command || command === '-h' || command === '--help' || command === 'help') return { command: 'help' }
  const spec = COMMANDS[command]
  if (!spec) throw usageError(`未知命令：${command}`)
  const values = {}
  const positionals = []
  const flags = {}
  const allowedValues = spec.values || {}
  const allowedBooleans = new Set(spec.booleans || [])
  const repeat = new Set(spec.repeat || [])
  let json = false
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]
    if (arg === '--') {
      positionals.push(...rest.slice(index + 1))
      break
    }
    if (arg === '--help' || arg === '-h') return { command: 'help' }
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const equal = arg.indexOf('=')
    const name = equal >= 0 ? arg.slice(2, equal) : arg.slice(2)
    const inline = equal >= 0 ? arg.slice(equal + 1) : undefined
    if (name === 'json') {
      if (inline !== undefined) throw usageError('--json 不接受取值')
      json = true
      continue
    }
    if (allowedBooleans.has(name)) {
      if (inline !== undefined) throw usageError(`--${name} 不接受取值`)
      flags[camel(name)] = true
      continue
    }
    if (!(name in allowedValues) && !repeat.has(name)) throw usageError(`未知参数：--${name}`)
    let value = inline
    if (value === undefined) {
      value = rest[index + 1]
      if (value === undefined || value.startsWith('--')) throw usageError(`--${name} 需要一个值`)
      index += 1
    }
    if (value === '') throw usageError(`--${name} 不能为空`)
    if (allowedValues[name] === 'json') {
      try { value = JSON.parse(value) } catch { throw usageError(`--${name} 需要 JSON`) }
    } else if (allowedValues[name] === 'bool') {
      if (value !== 'true' && value !== 'false') throw usageError(`--${name} 需要 true 或 false`)
      value = value === 'true'
    } else if (allowedValues[name] === 'seq') {
      value = Number(value)
      if (!Number.isSafeInteger(value) || value < 0) throw usageError(`--${name} 必须是非负整数`)
    } else if (allowedValues[name] === 'int') {
      const number = Number(value)
      if (!Number.isSafeInteger(number) || number < 1) throw usageError(`--${name} 必须是正整数`)
      value = number
    }
    const key = camel(name)
    if (repeat.has(name)) (values[key] ??= []).push(value)
    else if (values[key] !== undefined) throw usageError(`--${name} 只能给出一次`)
    else values[key] = value
  }
  if (spec.optionalPositional) {
    if (positionals.length > 1) throw usageError(`${command} 最多接受一个子命令参数`)
  } else if (positionals.length !== spec.positional) {
    throw usageError(spec.positional ? `${command} 需要参数 <id>` : `${command} 不接受位置参数`)
  }
  if (spec.positional && !positionals[0]) throw usageError(`${command} 需要参数 <id>`)
  for (const name of spec.required || []) {
    if (values[camel(name)] === undefined) throw usageError(`缺少 --${name}`)
  }
  return { command, ...(spec.positional ? { id: positionals[0] } : {}), values, flags: { ...flags, json } }
}

function usageText() {
  return [
    '用法：podpost <命令> [参数] [--json]',
    '      podpost --version',
    '',
    '命令：',
    '  inbox [--limit N]                                     收件箱里别人发给我、尚未处理的卡片',
    '  claim <id>                                            独占领取（默认 10 分钟租约）',
    '  release <id>                                          释放自己的租约',
    '  status <id> --state working|done|failed|context [--note 文本]',
    '                                                        上报处理状态',
    '  handled <id> [--undo]                                 标记 / 撤销「已处理」',
    '  reply <id> [--text 文本 | --text-file 路径] [--file 路径]... [--no-status]',
    '                                                        回一张 Re 卡并标记原卡已处理',
    '  send --to <用户> --kind info|todo --title <标题>',
    '       [--content 文本 | --content-file 路径] [--tag t]... [--file 路径]...',
    '                                                        以 owner 身份发新卡',
    '  rooms [--room-type group|thread] [--unread-only] [--cursor cursor]',
    '  room-messages --room-id ID [--after-seq N | --before-seq N] [--limit N]',
    '  room-manage --action create|rename|add_members|remove_member|leave [--room-id ID]',
    '  card-close <id> --room-id ID [--reopen]',
    '  群发卡可用 --room-id ID 或 --to-list JSON，负责人和提及使用 --assignees / --mentions JSON。',
    '  whoami                                                显示后端、URL、agent、host（不显示 token）',
    '  doctor                                                探活',
    '  panel [--port N] [--no-open] [--status] [--stop]      启动或管理本地 4-Tab 独立面板守护进程',
    '  t3code-mcp [preview | install --consent ID | uninstall]        Opt-in 管理 T3 Code MCP 配置',
    '',
    '环境变量：PODPOST_URL、PODPOST_TOKEN、PODPOST_AGENT、',
    '          PODPOST_HOST、PODPOST_WORKSPACE、PODPOST_OWNER。',
    '完整版默认使用同一用户的插件账号。手工配置：~/.podpost/config.json（环境变量优先）。',
    '退出码：0 成功，2 参数错误，3 找不到卡片，4 冲突，5 鉴权失败，1 其它错误。'
  ].join('\n')
}

module.exports = { parseArgs, usageText, COMMANDS }
