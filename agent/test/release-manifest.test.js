'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { execFileSync, spawn, spawnSync } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const { tmpdir } = require('node:os')
const readline = require('node:readline')
const { RUNTIME_FILES, createReleaseManifest, manifestDigest, renderLauncherSource,
  renderCliLauncherSource } = require('../lib/release-manifest')

function installation(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'podpost-launch-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = path.resolve(__dirname, '..')
  const launcher = path.join(root, 'mcp.js')
  const cli = path.join(root, 'podpost.js')
  fs.writeFileSync(launcher, renderLauncherSource())
  fs.writeFileSync(cli, renderCliLauncherSource())
  fs.mkdirSync(path.join(root, 'releases'))
  function activate(version) {
    const stage = fs.mkdtempSync(path.join(root, 'stage-'))
    for (const name of RUNTIME_FILES) {
      fs.mkdirSync(path.dirname(path.join(stage, name)), { recursive: true })
      fs.copyFileSync(path.join(source, name), path.join(stage, name))
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(stage, 'package.json')))
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ ...pkg, version }))
    const manifest = createReleaseManifest(stage)
    const dir = path.join(root, 'releases', version + '-' + manifest.digest)
    fs.writeFileSync(path.join(stage, 'version.json'), JSON.stringify(manifest))
    fs.renameSync(stage, dir)
    fs.writeFileSync(path.join(root, 'next.json'), JSON.stringify({ version, digest: manifest.digest }))
    fs.renameSync(path.join(root, 'next.json'), path.join(root, 'current.json'))
    return { dir, manifest }
  }
  const env = { PATH: process.env.PATH, HOME: root }
  return { root, launcher, cli, env, activate }
}

test('release digest uses the frozen file list and ASCII checksum lines', () => {
  const root = path.resolve(__dirname, '..')
  const contract = fs.readFileSync(path.join(root, '../docs/bundled-mcp-protocol.md'), 'utf8')
  const paths = contract.match(/\x60{3}text\n([^\x60]*)\x60{3}/)[1].trim().split('\n').sort()
  assert.deepEqual(RUNTIME_FILES, paths)
  assert.deepEqual(require('../package.json').files.slice().sort(), paths)
  const hash = input => createHash('sha256').update(input).digest('hex')
  const lines = paths.map(p => hash(fs.readFileSync(path.join(root, p))) + '  ' + p + '\n')
  const manifest = createReleaseManifest(root)
  assert.equal(manifest.digest, hash(lines.join('')))
  assert.equal(manifest.version, require('../package.json').version)
  assert.throws(() => manifestDigest({ ...manifest.files, extra: manifest.digest }))
})

test('new stdio and CLI processes follow the active pointer, existing processes keep their release', { timeout: 15000 }, async t => {
  const { launcher, cli, env, activate } = installation(t)
  const oldVersion = require('../package.json').version
  activate(oldVersion)
  const old = spawn(process.execPath, [launcher], { env, stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = readline.createInterface({ input: old.stdout })[Symbol.asyncIterator]()
  t.after(() => old.kill())
  async function request(id, method) {
    old.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method }) + '\n')
    const line = await lines.next()
    assert.equal(line.done, false)
    return JSON.parse(line.value).result
  }
  assert.equal((await request(1, 'initialize')).serverInfo.version, oldVersion)
  const newVersion = oldVersion + '-upgrade.1'
  activate(newVersion)
  assert.equal(execFileSync(process.execPath, [cli, '--version'], { env, encoding: 'utf8' }).trim(), newVersion)
  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n'
  assert.equal(JSON.parse(execFileSync(process.execPath, [launcher], { env, input })).result.serverInfo.version, newVersion)
  assert.equal((await request(2, 'initialize')).serverInfo.version, oldVersion)
  assert.equal((await request(3, 'tools/list')).tools.length, 12)
  const exited = once(old, 'exit')
  old.stdin.end()
  assert.equal((await exited)[0], 0)
})

test('both launchers reject invalid pointers, symlinks, tampered files and extra files before loading', t => {
  const { root, launcher, cli, env, activate } = installation(t)
  const { dir, manifest } = activate(require('../package.json').version)
  const current = path.join(root, 'current.json')
  const original = fs.readFileSync(current)
  function rejected() {
    for (const script of [launcher, cli]) {
      const child = spawnSync(process.execPath, [script, '--version'], { env, encoding: 'utf8', input: '' })
      assert.equal(child.status, 1)
      assert.equal(child.stdout, '')
      assert.match(child.stderr, /invalid or unavailable MCP release/)
    }
  }
  fs.writeFileSync(current, JSON.stringify({ version: '../elsewhere', digest: manifest.digest }))
  rejected()
  fs.writeFileSync(current, original)
  fs.renameSync(dir, path.join(root, 'moved'))
  fs.symlinkSync(path.join(root, 'moved'), dir, 'dir')
  rejected()
  fs.unlinkSync(dir)
  fs.renameSync(path.join(root, 'moved'), dir)
  const dependency = path.join(dir, 'lib/config.js')
  fs.renameSync(dependency, path.join(root, 'saved.js'))
  fs.symlinkSync(path.join(root, 'saved.js'), dependency)
  rejected()
  fs.unlinkSync(dependency)
  fs.renameSync(path.join(root, 'saved.js'), dependency)
  fs.writeFileSync(path.join(dir, 'bin/package.json'), '{}')
  rejected()
  fs.unlinkSync(path.join(dir, 'bin/package.json'))
  fs.appendFileSync(dependency, '\n')
  rejected()
})
