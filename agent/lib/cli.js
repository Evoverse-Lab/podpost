'use strict'

const { parseArgs, usageText } = require('./args')
const { loadConfig } = require('./config')
const { createActions } = require('./actions')
const { PodpostError, EXIT } = require('./errors')

function dispatch(actions, parsed) {
  const { file, tag, ...values } = parsed.values
  const command = parsed.command.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
  if (!Object.hasOwn(actions, command) || typeof actions[command] !== 'function') throw new PodpostError(`未知命令：${command}`, EXIT.usage)
  return actions[command]({ ...values, ...parsed.flags, id: parsed.id, files: file, tags: tag })
}

function format(command, result) {
  switch (command) {
    case 'inbox': {
      if (!result.cards.length) return '没有待处理卡片'
      return result.cards
        .map(card => `${card.id}  ${card.from}  ${card.card.kind === 'todo' ? '[todo]' : '[info]'}  ${card.card.title}  ${new Date(card.at).toISOString()}`)
        .join('\n')
    }
    case 'claim': return `已领取 ${result.claim.agent}，租约到 ${new Date(result.claim.expiresAt).toISOString()}`
    case 'release': return '已释放'
    case 'status': return '已上报状态'
    case 'handled': return '已更新处理标记'
    case 'reply':
    case 'send': {
      const warnings = []
      if (result.self_copy === 'failed') warnings.push('自己的同步副本未保存')
      if (result.handled === 'failed') warnings.push('原卡已处理标记未保存')
      if (result.status === 'failed') warnings.push('完成状态未上报')
      const note = warnings.length ? '（对方已收到，' + warnings.join('，') + '）' : ''
      return `${command === 'reply' ? '已回复' : '已发送'}，消息 ${result.messageId}${note}`
    }
    case 'whoami': return Object.entries(result).map(([key, value]) => `${key}: ${value}`).join('\n')
    case 'doctor': return `ok: ${result.backend} ${result.url}${result.warning ? `\n警告：${result.warning}` : ''}`
    default: return JSON.stringify(result)
  }
}

function fail(error, json) {
  const known = error instanceof PodpostError
    ? error
    : new PodpostError(error?.message || String(error), EXIT.error)
  const payload = { ok: false, error: known.code, message: known.message, exitCode: known.exitCode }
  if (json) process.stdout.write(JSON.stringify(payload) + '\n')
  else process.stderr.write(`podpost: ${known.message}\n`)
  return known.exitCode
}

async function main(argv) {
  if (argv.length === 1 && argv[0] === '--version') {
    process.stdout.write(require('../package.json').version + '\n')
    return EXIT.ok
  }
  let parsed
  try {
    parsed = parseArgs(argv)
  } catch (error) {
    return fail(error, argv.includes('--json'))
  }
  if (parsed.command === 'help') {
    process.stdout.write(usageText() + '\n群聊命令使用 Podpost Server API 2。\n')
    return EXIT.ok
  }
  if (parsed.command === 'panel') {
    try {
      const daemon = require('../panel-daemon.cjs')
      return await daemon.runPanelCli(argv.slice(1))
    } catch (error) {
      return fail(error, parsed.flags.json)
    }
  }
  if (parsed.command === 't3code-mcp') {
    try {
      const daemon = require('../panel-daemon.cjs')
      return await daemon.runT3CodeMcpCli(argv.slice(1))
    } catch (error) {
      return fail(error, parsed.flags.json)
    }
  }
  try {
    const actions = createActions(loadConfig())
    const result = await dispatch(actions, parsed)
    process.stdout.write((parsed.flags.json ? JSON.stringify(result) : format(parsed.command, result)) + '\n')
    return EXIT.ok
  } catch (error) {
    return fail(error, parsed.flags.json)
  }
}

module.exports = { main, dispatch, format }
