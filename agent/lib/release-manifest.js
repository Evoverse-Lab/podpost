'use strict'

// Release tools and desktop installers use the same shipped file list.
const RUNTIME_FILES = Object.freeze([
  'README.md', 'bin/podpost.js', 'lib/actions.js', 'lib/args.js',
  'lib/cli.js', 'lib/config.js', 'lib/errors.js', 'lib/lite.js',
  'lib/plugin-account.js', 'lib/release-manifest.js', 'lib/rooms.js', 'mcp.js',
  'package.json'
])

function manifestDigest(files) {
  const { createHash } = require('node:crypto')
  const { deepStrictEqual, match } = require('node:assert/strict')
  deepStrictEqual(Object.keys(files).sort(), RUNTIME_FILES)
  const hash = createHash('sha256')
  for (const name of RUNTIME_FILES) {
    match(files[name], /^[0-9a-f]{64}$/)
    hash.update(files[name] + '  ' + name + '\n')
  }
  return hash.digest('hex')
}

function createReleaseManifest(agentRoot) {
  const fs = require('node:fs')
  const path = require('node:path')
  const { createHash } = require('node:crypto')
  if (!fs.lstatSync(agentRoot).isDirectory()) throw new Error('Invalid payload directory')
  const root = fs.realpathSync(agentRoot)
  const files = {}
  let version
  for (const name of RUNTIME_FILES) {
    const file = path.join(root, name)
    if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) {
      throw new Error('Invalid payload file: ' + name)
    }
    const bytes = fs.readFileSync(file)
    files[name] = createHash('sha256').update(bytes).digest('hex')
    if (name === 'package.json') version = JSON.parse(bytes).version
  }
  return { version, digest: manifestDigest(files), files }
}

// Serialized into each standalone launcher. Keep all external imports local so
// launchers work on a host with only Node and the installed release tree.
function launch(entry) {
  const fs = require('node:fs')
  const path = require('node:path')
  const assert = require('node:assert/strict')
  const base = fs.realpathSync(__dirname)
  function readMetadata(filename) {
    assert.ok(fs.lstatSync(filename).isFile())
    return JSON.parse(fs.readFileSync(filename, 'utf8'))
  }
  const { version, digest } = readMetadata(path.join(base, 'current.json'))
  assert.match(version, /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
  assert.match(digest, /^[0-9a-f]{64}$/)
  const release = path.join(base, 'releases', version + '-' + digest)
  assert.equal(fs.realpathSync(release), release)
  const manifest = readMetadata(path.join(release, 'version.json'))
  assert.equal(manifest.version, version)
  assert.equal(manifest.digest, digest)
  const expected = [...RUNTIME_FILES, 'version.json']
  for (const dir of ['', 'lib', 'bin']) {
    const directory = path.join(release, dir)
    assert.ok(fs.lstatSync(directory).isDirectory())
    const prefix = dir ? dir + '/' : ''
    const names = expected.filter(name => name.startsWith(prefix))
      .map(name => name.slice(prefix.length).split('/')[0])
    assert.deepEqual(fs.readdirSync(directory).sort(), [...new Set(names)].sort())
  }
  assert.deepEqual(createReleaseManifest(release), manifest)
  const filename = path.join(release, entry)
  const mod = require(filename)
  if (entry === 'mcp.js') {
    if (typeof mod.main === 'function') mod.main()
    else {
      // Pre-0.3 MCP entry points only start stdio when executed directly.
      const child = require('node:child_process').spawn(process.execPath, [filename], { stdio: 'inherit' })
      child.on('error', () => { process.exitCode = 1 })
      child.on('exit', code => { process.exitCode = code ?? 1 })
      process.on('SIGTERM', () => child.kill('SIGTERM'))
    }
  }
}

function launcher(entry) {
  return [
    '#!/usr/bin/env node', "'use strict'",
    'const RUNTIME_FILES = ' + JSON.stringify(RUNTIME_FILES),
    manifestDigest.toString(), createReleaseManifest.toString(), launch.toString(),
    'try { launch(' + JSON.stringify(entry) + ') } catch {',
    "  process.stderr.write('Podpost: invalid or unavailable MCP release\\n')",
    '  process.exitCode = 1', '}', ''
  ].join('\n')
}

const renderLauncherSource = () => launcher('mcp.js')
const renderCliLauncherSource = () => launcher('bin/podpost.js')

module.exports = { RUNTIME_FILES, manifestDigest, createReleaseManifest, renderLauncherSource, renderCliLauncherSource }
