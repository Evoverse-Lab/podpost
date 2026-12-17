import { createRequire } from 'node:module'
import type { BackendKind, McpTargetStatus } from './protocol'
import { windowsCliPaths } from './windows-cli'

const loadBuiltin = createRequire(import.meta.url)
const release = loadBuiltin('./mcp-release.cjs') as {
  RUNTIME_FILES: readonly string[]
  renderLauncherSource(): string
  renderCliLauncherSource(): string
}
export const MCP_FILES = release.RUNTIME_FILES
export const launchers = { mcp: release.renderLauncherSource(), cli: release.renderCliLauncherSource() }

export type McpPayload = { version: string; digest: string; files: Record<string, string> }
export type McpNode = NonNullable<McpTargetStatus['node']>
export type McpCredential = { backend?: BackendKind; owner: string; url: string; token: string }

/** Also run over SSH. Keep dependencies inside this factory and use only Node built-ins. */
export function installerRuntime(load: typeof loadBuiltin, files: readonly string[], sources: typeof launchers,
  makeWindowsPaths: typeof windowsCliPaths = windowsCliPaths) {
  const fs: typeof import('node:fs') = load('node:fs')
  const path: typeof import('node:path') = load('node:path')
  const os: typeof import('node:os') = load('node:os')
  const { createHash, randomUUID }: typeof import('node:crypto') = load('node:crypto')
  const { spawnSync }: typeof import('node:child_process') = load('node:child_process')
  const windowsPaths = makeWindowsPaths(path.win32)
  const versionPattern = /^\d+\.\d+\.\d+$/
  const digestPattern = /^[a-f0-9]{64}$/
  const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const fail = () => { throw new Error('unsafe_mcp_files') }
  const isHelper = (bin: string) => /Orca Helper|Electron|\.app\/Contents\/Frameworks\//i.test(bin.replace(/\\/g, '/'))

  function stat(file: string) {
    return fs.lstatSync(file, { throwIfNoEntry: false })
  }

  function assertOwner(entry: NonNullable<ReturnType<typeof stat>>, mask: number) {
    if (process.getuid && (entry.uid !== process.getuid() || (entry.mode & (mask | 0o002)))) fail()
  }

  function privatePrimaryGroup(gid: number) {
    if (gid !== process.getgid?.()) return false
    try {
      const user = os.userInfo()
      if (user.gid !== gid || user.uid !== process.getuid?.()) return false
      const fields = (file: string) => fs.readFileSync(file, 'utf8').split(/\r?\n/).map(line => line.split(':'))
      const groups = fields('/etc/group').filter(group => group[2] === String(gid))
      if (groups.length !== 1 || groups[0][0] !== user.username ||
          groups[0][3]?.split(',').some(name => name && name !== user.username)) return false
      // Primary members usually do not appear in /etc/group's member column.
      const members = fields('/etc/passwd').filter(account => account[3] === String(gid))
      return members.length === 1 && members[0][0] === user.username && members[0][2] === String(user.uid)
    } catch { return false }
  }

  function directory(dir: string, create: boolean, mask = 0o077, agentConfig = false) {
    if (create) {
      try { fs.mkdirSync(dir, { mode: 0o700 }) }
      catch (error) { if ((error as { code?: string }).code !== 'EEXIST') throw error }
    }
    const entry = stat(dir)
    if (!entry) return false
    if (!entry.isDirectory()) fail()
    // The UPG allowance applies to Agent directories only. The installation,
    // ownership ledger and credentials retain their original strict masks.
    if (agentConfig && entry.mode & 0o020 && privatePrimaryGroup(entry.gid)) mask &= ~0o020
    assertOwner(entry, mask)
    return true
  }

  const agentDirectory = (dir: string, create = false) => directory(dir, create, 0o022, true)

  function read(file: string, mask = 0, owned = true, limit = 2_000_000): Buffer | undefined {
    const entry = stat(file)
    if (!entry) return
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > limit) fail()
    if (owned) assertOwner(entry, mask)
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    try {
      const current = fs.fstatSync(fd)
      if (current.dev !== entry.dev || current.ino !== entry.ino || current.size > limit) fail()
      return fs.readFileSync(fd)
    } finally { fs.closeSync(fd) }
  }

  function atomic(file: string, value: string | Uint8Array) {
    const temp = path.join(path.dirname(file), '.podpost-' + randomUUID())
    try {
      const fd = fs.openSync(temp, 'wx', 0o600)
      try { fs.writeFileSync(fd, value); fs.fsyncSync(fd) }
      finally { fs.closeSync(fd) }
      fs.renameSync(temp, file)
    } finally { fs.rmSync(temp, { force: true }) }
  }

  const json = (file: string, mask = 0) => {
    const data = read(file, mask)
    return data === undefined ? undefined : JSON.parse(data.toString()) as unknown
  }

  const valid = (version: unknown, digest: unknown) =>
    typeof version === 'string' && versionPattern.test(version) && typeof digest === 'string' && digestPattern.test(digest)
  const manifest = (hashes: Record<string, string>) => sha(files.map(file => hashes[file] + '  ' + file + '\n').join(''))

  function fromSource(source: string): McpPayload {
    if (!stat(source)?.isDirectory()) throw new Error('invalid_payload')
    const bytes = Object.fromEntries(files.map(file => {
      if (path.dirname(file) !== '.' && !stat(path.join(source, path.dirname(file)))?.isDirectory()) throw new Error('invalid_payload')
      const data = read(path.join(source, file), 0, false)
      if (!data) throw new Error('missing_payload')
      return [file, data.toString('base64')]
    }))
    const version = record(JSON.parse(Buffer.from(bytes['package.json'], 'base64').toString())).version
    if (typeof version !== 'string' || !versionPattern.test(version)) throw new Error('invalid_payload')
    const hashes = Object.fromEntries(files.map(file => [file, sha(Buffer.from(bytes[file], 'base64'))]))
    return { version, digest: manifest(hashes), files: bytes }
  }

  function verifyRelease(dir: string, version: string, digest: string) {
    if (!directory(dir, false)) return false
    const metadata = record(json(path.join(dir, 'version.json'), 0o077))
    const hashes = record(metadata.files)
    if (metadata.version !== version || metadata.digest !== digest || Object.keys(hashes).length !== files.length) return false
    const expected = new Set([...files, 'version.json'])
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name)
      if (name === 'bin' || name === 'lib') {
        directory(file, false)
        for (const child of fs.readdirSync(file)) if (!expected.delete(name + '/' + child)) return false
      } else if (!expected.delete(name)) return false
    }
    if (expected.size) return false
    const actual: Record<string, string> = {}
    for (const file of files) {
      const data = read(path.join(dir, file), 0o077)
      if (data === undefined || hashes[file] !== sha(data)) return false
      actual[file] = String(hashes[file])
    }
    return manifest(actual) === digest
  }

  function target(podpost: string) {
    const root = path.join(podpost, 'mcp')
    const releases = path.join(root, 'releases')
    const pointer = path.join(root, 'current.json')
    const launcher = path.join(root, 'mcp.js')
    const cli = path.join(root, 'podpost.js')
    const managed = () => read(launcher, 0o077)?.toString() === sources.mcp
    const managedCli = () => read(cli, 0o077)?.toString() === sources.cli
    function checkOwnership() {
      const previous = read(launcher, 0o077)
      // Prior installer from the frozen worker branch. Accept only its exact bytes.
      if (previous && previous.toString() !== sources.mcp &&
          sha(previous) !== '25afdb389bf6a584fff17fc7dfe15cc7cb5a301d2019be8c7664248991763f8f') fail()
      if (!previous && stat(pointer)) fail()
      if (stat(cli) && !managedCli()) fail()
    }
    const open = (create: boolean) => directory(podpost, create, 0o022) && directory(root, create)
    const resolveCurrent = () => {
      const { version, digest } = record(json(pointer, 0o077))
      return typeof version === 'string' && typeof digest === 'string' && valid(version, digest)
        ? { version, digest } : undefined
    }

    function installed() {
      if (!open(false) || !managed() || !managedCli() || !directory(releases, false)) return
      const current = resolveCurrent()
      if (current && verifyRelease(path.join(releases, current.version + '-' + current.digest), current.version, current.digest)) return current.version
    }

    function install(payload: McpPayload) {
      if (!valid(payload.version, payload.digest) || Object.keys(payload.files).length !== files.length) throw new Error('invalid_payload')
      const buffers = Object.fromEntries(files.map(file => {
        if (typeof payload.files[file] !== 'string') throw new Error('invalid_payload')
        return [file, Buffer.from(payload.files[file], 'base64')]
      }))
      const hashes = Object.fromEntries(files.map(file => [file, sha(buffers[file])]))
      if (manifest(hashes) !== payload.digest ||
          record(JSON.parse(buffers['package.json'].toString())).version !== payload.version) throw new Error('invalid_payload')
      open(true)
      checkOwnership()
      directory(releases, true)
      const { version, digest } = payload
      const live = path.join(releases, version + '-' + digest)
      if (!verifyRelease(live, version, digest)) {
        if (stat(live)) fail()
        const stage = fs.mkdtempSync(path.join(releases, '.stage-'))
        try {
          for (const file of files) {
            const name = path.join(stage, file)
            directory(path.dirname(name), true)
            atomic(name, buffers[file])
          }
          atomic(path.join(stage, 'version.json'), JSON.stringify({ version, digest, files: hashes }))
          if (!verifyRelease(stage, version, digest)) fail()
          try { fs.renameSync(stage, live) }
          catch (error) { if (!verifyRelease(live, version, digest)) throw error }
        } finally { fs.rmSync(stage, { recursive: true, force: true }) }
      }
      if (!managed()) atomic(launcher, sources.mcp)
      if (!managedCli()) atomic(cli, sources.cli)
      const current = resolveCurrent()
      if (current?.version !== version || current.digest !== digest) atomic(pointer, JSON.stringify({ version, digest }))
      return version
    }

    function uninstall() {
      if (!open(false)) return
      checkOwnership()
      if (directory(releases, false)) {
        for (const entry of fs.readdirSync(releases)) {
          const match = /^(\d+\.\d+\.\d+)-([a-f0-9]{64})$/.exec(entry)
          if (!match) continue
          const dir = path.join(releases, entry)
          if (!verifyRelease(dir, match[1], match[2])) fail()
          fs.rmSync(dir, { recursive: true })
        }
      }
      if (stat(pointer) && !resolveCurrent()) fail()
      fs.rmSync(pointer, { force: true })
      fs.rmSync(launcher, { force: true })
      fs.rmSync(cli, { force: true })
    }

    return { root, launcher, open, install, installed, uninstall }
  }

  function versionBins(dir: string, bin: string) {
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && /^v?\d+\.\d+\.\d+$/.test(entry.name))
        .map(entry => entry.name)
        .sort((a, b) => b.replace(/^v/, '').localeCompare(a.replace(/^v/, ''), 'en', { numeric: true }))
        .map(version => path.join(dir, version, bin))
    } catch { return [] }
  }

  const nvmBins = (home: string, env = process.env) =>
    versionBins(path.join(env.NVM_DIR || path.join(home, '.nvm'), 'versions', 'node'), 'bin')

  function probeNode(home: string, env = process.env, exec = process.execPath, electron = process.versions.electron,
    platform = process.platform): McpNode | undefined {
    const windows = platform === 'win32'
    const search = windows ? path.win32 : path.posix
    const excluded = ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_COMPILE_CACHE', 'NODE_V8_COVERAGE']
    const clean = windows ? windowsPaths.environment(env, excluded) : { ...env }
    for (const name of excluded) delete clean[name]
    const candidates = electron ? [] : [exec]
    if (windows) {
      const envPath = (name: string) => windowsPaths.unquote(windowsPaths.value(env, name) ?? '')
      const local = envPath('LOCALAPPDATA') || search.join(home, 'AppData', 'Local')
      const system = ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)'].map(envPath)
        .filter(windowsPaths.absolute).map(dir => search.join(dir, 'nodejs'))
      const app = windowsPaths.absolute(local) ? search.join(local, 'Programs', 'nodejs') : ''
      const dirs = windowsPaths.distinct([...windowsPaths.directories(env), envPath('NVM_SYMLINK'), ...system, app])
      candidates.push(...dirs.map(dir => search.join(dir, 'node.exe')))
    } else {
      const fromPath = (env.PATH ?? '').split(search.delimiter).filter(search.isAbsolute).map(dir => search.join(dir, 'node'))
      const fnm = search.join(env.FNM_DIR || search.join(home, '.fnm'), 'node-versions')
      const which = spawnSync('/usr/bin/which', ['node'], { encoding: 'utf8', timeout: 1500, env: clean })
      candidates.push(...fromPath, ...(which.status === 0 ? [which.stdout.trim()] : []),
        ...nvmBins(home, env).map(dir => search.join(dir, 'node')), ...versionBins(fnm, 'installation/bin/node'),
        search.join(home, 'node24/bin/node'), search.join(env.VOLTA_HOME || search.join(home, '.volta'), 'bin/node'),
        search.join(env.ASDF_DATA_DIR || search.join(home, '.asdf'), 'shims/node'),
        search.join(env.NODENV_ROOT || search.join(home, '.nodenv'), 'shims/node'),
        search.join(home, '.local/bin/node'), '/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node')
    }
    for (const bin of windows ? windowsPaths.distinct(candidates) : new Set(candidates)) {
      if (!search.isAbsolute(bin) || isHelper(bin) || (windows && search.extname(bin).toLowerCase() !== '.exe')) continue
      try {
        if (windows && !fs.statSync(bin).isFile()) continue
        if (isHelper(fs.realpathSync(bin))) continue
      }
      catch { continue }
      const result = spawnSync(bin, ['-e', 'if (!process.versions.electron && process.release.name === "node") process.stdout.write(process.version)'],
        { encoding: 'utf8', timeout: 5000, env: clean, windowsHide: true })
      const version = result.stdout?.trim()
      const number = /^v(\d+)\.\d+\.\d+$/.exec(version ?? '')
      if (result.status === 0 && number && Number(number[1]) >= 20) return { path: bin, version: version! }
    }
  }

  return { fromSource, target, probeNode, nvmBins, isHelper, directory, agentDirectory, read, json, atomic, sha, windowsPaths }
}

export const installer = installerRuntime(loadBuiltin, MCP_FILES, launchers)
export const agentPayload = () => installer.fromSource(loadBuiltin('node:url').fileURLToPath(new URL('../agent/', import.meta.url)))
