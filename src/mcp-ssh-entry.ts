// Build the standalone SSH script with node scripts/build-mcp-ssh.mjs.
import { createReadStream } from 'node:fs'
import type { WireFrame, WireResult } from './mcp-remote'
import { installerRuntime, MCP_FILES, launchers } from './mcp-installer'
import { agentRuntime } from './mcp-agents'

function remoteIdentity() {
  const os: typeof import('node:os') = require('node:os')
  const fs: typeof import('node:fs') = require('node:fs')
  const crypto: typeof import('node:crypto') = require('node:crypto')
  const home = os.homedir()
  const user = os.userInfo().username
  let machine = ''
  try { machine = fs.readFileSync('/etc/machine-id', 'utf8').trim() } catch { /* macOS */ }
  const identity = crypto.createHash('sha256').update(JSON.stringify([user, home, os.hostname(), machine])).digest('hex')
  return { home, user, identity }
}

function remoteEntry(frame: WireFrame): WireResult {
  const path: typeof import('node:path') = require('node:path')
  const fs: typeof import('node:fs') = require('node:fs')
  const io = installerRuntime(require, MCP_FILES, launchers)
  const { home, user, identity } = remoteIdentity()
  if (frame.action !== 'probe' && identity !== frame.identity) throw new Error('identity_changed')
  const podpost = path.join(home, '.podpost')
  const installation = io.target(podpost)
  const node = { path: process.execPath, version: process.version }
  const result: WireResult = { user, identity, node, launcher: installation.launcher }
  if (frame.action === 'probe') return result

  const accountDir = path.join(podpost, 'plugin-account')
  const accountFile = path.join(accountDir, 'account.json')
  const accountMark = path.join(installation.root, 'remote-account.json')
  const managedHashes = () => {
    const managed = io.json(accountMark, 0o077)
    return Array.isArray(managed) ? managed : []
  }
  if (frame.action === 'account' || frame.action === 'clear') {
    const write = frame.action === 'account'
    if (!installation.open(write)) return result
    if (!io.directory(accountDir, write)) {
      fs.rmSync(accountMark, { force: true })
      return result
    }
    const before = io.read(accountFile, 0o077)
    const known = managedHashes()
    const prior = before && io.sha(before)
    if (prior && !known.includes(prior)) throw new Error('account_conflict')
    if (frame.action === 'account') {
      const { owner, url, token, backend = 'lite' } = frame.credential
      if (!owner || !url || !token || backend !== 'lite') throw new Error('invalid_account')
      const contents = JSON.stringify({ backend, owner, url, token })
      const digest = io.sha(contents)
      // Either fingerprint remains removable if a crash interrupts replacement.
      io.atomic(accountMark, JSON.stringify(prior ? [prior, digest] : [digest]))
      if (prior !== digest) io.atomic(accountFile, contents)
      io.atomic(accountMark, JSON.stringify([digest]))
    } else {
      fs.rmSync(accountFile, { force: true })
      fs.rmSync(accountMark, { force: true })
    }
  } else if (frame.action === 'install') {
    result.version = installation.install(frame.payload)
  } else if (frame.action === 'uninstall') {
    agentRuntime(require, io).registry(home, podpost, node.path).uninstall()
    installation.uninstall()
  } else if (frame.action === 'agents') {
    result.entries = agentRuntime(require, io).registry(home, podpost, node.path).reconcile(frame.agents, frame.write)
  } else if (frame.action === 'status') {
    const version = installation.installed()
    if (version) result.version = version
    const account = installation.open(false) && io.directory(accountDir, false) && io.read(accountFile, 0o077)
    result.account = !account ? 'absent' : managedHashes().includes(io.sha(account)) ? 'synced' : 'unknown'
  }
  return result
}

async function main() {
  process.stdout.write('\nPODPOST_IDENTITY ' + remoteIdentity().identity + '\n')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of createReadStream('', { fd: 3 })) {
    size += chunk.length
    if (size > 2_000_000) throw new Error('invalid_frame')
    chunks.push(chunk)
  }
  const frame: WireFrame = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!['probe', 'status', 'clear', 'uninstall', 'install', 'account', 'agents'].includes(frame.action) ||
      Object.hasOwn(frame, 'source')) throw new Error('invalid_frame')
  const result = remoteEntry(frame)
  process.stdout.write('\nPODPOST_MCP ' + JSON.stringify({ ok: true, result }) + '\n')
}
void main().catch(error => {
  const code = ['identity_changed', 'account_conflict'].includes(error.message) ? error.message : 'remote_operation_failed'
  process.stdout.write('\nPODPOST_MCP ' + JSON.stringify({ ok: false, code }) + '\n')
})
