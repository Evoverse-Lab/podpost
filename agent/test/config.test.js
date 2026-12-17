'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { loadConfig, configPermissionWarning } = require('../lib/config')
const { LiteBackend } = require('../lib/lite')
const { EXIT, PodpostError } = require('../lib/errors')

function home(contents, mode) {
  const dir = mkdtempSync(join(tmpdir(), 'podpost-config-'))
  if (contents !== undefined) writeFileSync(join(dir, 'config.json'), contents, { mode: mode ?? 0o600 })
  return dir
}

test('file config is read and environment variables win', () => {
  const dir = home(JSON.stringify({
    backend: 'lite', url: 'https://file.test', token: 'file-token',
    agent: 'codex', host: 'box', workspace: 'ws', owner: 'lin'
  }))
  try {
    const config = loadConfig({}, dir)
    assert.equal(config.backend, 'lite')
    assert.equal(config.url, 'https://file.test')
    assert.equal(config.token, 'file-token')
    assert.equal(config.agent, 'codex')
    assert.equal(config.host, 'box')
    assert.equal(config.workspace, 'ws')
    assert.equal(config.owner, 'lin')
    assert.equal(config.configPath, join(dir, 'config.json'))

    const overridden = loadConfig({
      PODPOST_URL: 'https://env.test', PODPOST_TOKEN: 'env-token',
      PODPOST_AGENT: 'claude', PODPOST_HOST: 'remote-a', PODPOST_OWNER: 'someone'
    }, dir)
    assert.equal(overridden.url, 'https://env.test')
    assert.equal(overridden.token, 'env-token')
    assert.equal(overridden.agent, 'claude')
    assert.equal(overridden.host, 'remote-a')
    assert.equal(overridden.owner, 'someone')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('defaults: lite backend, process-name agent and short host', () => {
  const dir = home()
  try {
    const config = loadConfig({}, dir)
    assert.equal(config.backend, 'lite')
    assert.equal(config.url, undefined)
    assert.equal(config.token, undefined)
    assert.ok(config.agent.length > 0)
    assert.ok(config.host.length > 0)
    assert.equal(config.owner, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('broken config exits 2 with a clear message', () => {
  for (const contents of ['{', '[]']) {
    const dir = home(contents)
    try {
      assert.throws(() => loadConfig({}, dir), (error) => error instanceof PodpostError && error.exitCode === EXIT.usage)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('doctor warns when the token file is readable by others', () => {
  const loose = home(JSON.stringify({ token: 'x' }), 0o644)
  const tight = home(JSON.stringify({ token: 'x' }), 0o600)
  try {
    assert.match(configPermissionWarning(loadConfig({}, loose)), /chmod 600/)
    assert.equal(configPermissionWarning(loadConfig({}, tight)), undefined)
    assert.equal(configPermissionWarning(loadConfig({}, join(loose, 'missing'))), undefined)
  } finally {
    rmSync(loose, { recursive: true, force: true })
    rmSync(tight, { recursive: true, force: true })
  }
})

test('whoami never prints the token', async () => {
  const config = loadConfig({
    PODPOST_URL: 'https://pod.test', PODPOST_TOKEN: 'super-secret-token', PODPOST_AGENT: 'claude', PODPOST_HOST: 'remote-a'
  }, home())
  const backend = new LiteBackend(config, async () => new Response('{}', { status: 200 }))
  const who = backend.whoami()
  assert.equal(who.backend, 'lite')
  assert.equal(who.url, 'https://pod.test')
  assert.ok(!JSON.stringify(who).includes('super-secret-token'))
  assert.equal('token' in who, false)
})

test('plugin credentials require matching backend, endpoint and owner and preserve manual tokens', t => {
  const { PluginAccount } = require('../lib/plugin-account')
  const dir = home()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const account = new PluginAccount(dir)
  const owner = 'alice', url = 'http://localhost:8177', token = 'fixture-only'
  account.write(owner, url, token)
  for (const selection of [{}, { PODPOST_BACKEND: 'lite', PODPOST_URL: url, PODPOST_OWNER: owner }]) {
    const config = loadConfig(selection, dir)
    assert.equal(config.backend, 'lite')
    assert.equal(config.owner, owner)
    assert.equal(config.url, url)
    assert.equal(config.token, token)
  }
  for (const selection of [{ PODPOST_URL: url + '/elsewhere' }, { PODPOST_OWNER: 'bob' }]) {
    assert.equal(loadConfig(selection, dir).token, undefined)
  }
  assert.throws(() => loadConfig({ PODPOST_BACKEND: 'unknown' }, dir), /配置/)
  assert.equal(loadConfig({ PODPOST_TOKEN: 'manual' }, dir).token, 'manual')
  writeFileSync(account.path, JSON.stringify({ backend: 'unknown', owner, url, token }))
  assert.equal(loadConfig({}, dir).token, undefined)

  const alias = { backend: 'lite', username: owner, serverUrl: url, token }
  writeFileSync(account.path, JSON.stringify(alias))
  assert.deepEqual(account.read(), { backend: 'lite', owner, url, token })
  assert.ok(loadConfig({}, dir).token === token)
  writeFileSync(account.path, JSON.stringify({ ...alias, owner: 'bob' }))
  assert.throws(() => loadConfig({}, dir), /账号文件不可用/)
})
