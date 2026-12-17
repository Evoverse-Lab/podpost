'use strict'

const { readFileSync, statSync } = require('node:fs')
const { homedir, hostname } = require('node:os')
const { basename, join } = require('node:path')
const { usageError } = require('./errors')

const { PluginAccount } = require('./plugin-account')

function defaultHome() {
  return join(homedir(), '.podpost')
}

/** The contract's "进程名" fallback: the script currently running. */
function defaultAgent() {
  const script = process.argv[1] ? basename(process.argv[1]).replace(/\.(?:c|m)?js$/, '') : ''
  return script || 'agent'
}

function defaultHost() {
  return (hostname() || 'localhost').split('.')[0]
}

function readFileConfig(home) {
  const path = join(home, 'config.json')
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return { path, values: {} }
    throw usageError(`无法读取配置文件 ${path}：${error.message}`)
  }
  let values
  try {
    values = JSON.parse(text)
  } catch {
    throw usageError(`配置文件不是合法 JSON：${path}`)
  }
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw usageError(`配置文件必须是 JSON 对象：${path}`)
  }
  return { path, values }
}

/**
 * Environment variables win over `~/.podpost/config.json`; the contract's keys are
 * `PODPOST_BACKEND/URL/TOKEN/AGENT/HOST/WORKSPACE` and the lowercase file keys.
 */
function loadConfig(env = process.env, home = defaultHome()) {
  const file = readFileConfig(home)
  const value = (key) => {
    const fromEnv = env['PODPOST_' + key.toUpperCase()]
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
    const fromFile = file.values[key]
    return typeof fromFile === 'string' && fromFile.trim() !== '' ? fromFile.trim() : undefined
  }
  const owner = value('owner') || value('username') || (typeof env.PODPOST_USER === 'string' && env.PODPOST_USER.trim()) || undefined
  const backend = value('backend') || 'lite'
  if (backend !== 'lite') throw usageError('该配置不是 Podpost 自托管服务账号')
  let connection = {
    backend,
    url: value('url'),
    token: value('token'),
    owner,
    configPath: file.path
  }
  if (!connection.token) {
    const account = new PluginAccount(home)
    const saved = account.read()
    if (saved !== null) {
      if (![saved.owner, saved.url, saved.token].every(v => typeof v === 'string' && v.trim())) {
        throw usageError('Podpost 插件账号文件不完整')
      }
      if ((!connection.url || connection.url === saved.url) && (!owner || owner === saved.owner)) {
        connection = { backend: saved.backend, url: saved.url, owner: saved.owner, token: saved.token, configPath: account.path }
      }
    }
  }
  return {
    ...connection,
    agent: value('agent') || (typeof env.ORCA_AGENT === 'string' && env.ORCA_AGENT.trim()) || defaultAgent(),
    host: value('host') || defaultHost(),
    workspace: value('workspace'),
    home
  }
}

/** Every network operation needs a URL, a token and a known backend. */
function requireConnection(config) {
  if (config.backend !== 'lite') {
    throw usageError(`未知 Podpost 服务类型 ${config.backend}`)
  }
  if (!config.url) throw usageError('缺少 PODPOST_URL（或 ~/.podpost/config.json 的 url）')
  if (!config.token) throw usageError('缺少 PODPOST_TOKEN（或 ~/.podpost/config.json 的 token）')
}

/** Doctor's hint: a token file other users can read is a leak waiting to happen. */
function configPermissionWarning(config) {
  try {
    const mode = statSync(config.configPath).mode
    if ((mode & 0o077) !== 0) return `配置文件权限过宽（${(mode & 0o777).toString(8)}），建议 chmod 600 ${config.configPath}`
  } catch {
    // No config file: environment variables are in use, nothing to check.
  }
  return undefined
}

module.exports = { loadConfig, requireConnection, configPermissionWarning, defaultHome }
