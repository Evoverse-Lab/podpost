// Orca bridge: hands cards to Orca-managed agents through the `orca` CLI. A bot takes a
// handoff in a new chat; an orchestration worker starts with the card as its spec. One real
// terminal in the Bots home is the plugin's identity, so replies and worker reports have a
// mailbox. See docs/orca-bridge-probe.md (ctx-orca-bridge) for the probed command shapes.
import { spawn, type SpawnOptionsWithStdioTuple } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { posix, win32, join } from 'node:path'
import type { Readable } from 'node:stream'
import type { JsonValue } from 'orca/worker'
import type { CardHandoffInput, OrcaCliInfo, OrcaHandoff, OrcaHost, OrcaIdentityInfo, OrcaSettings, OrcaTree } from './protocol'
import { contextText, defaultHandoffMode, HANDOFF_CARD_LIMIT, kbHandoffText, truncateTerminalText } from './card-text'
import { putBestEffortCache, putCriticalJson, truncateUtf8 } from './bounded-storage'
import { classifyFailure, failureLabel, replyFailure } from './handoff-failure'
import { handoffDeliveryId } from './idempotency'
import {
  compactCompletedHandoff,
  HANDOFFS_ACTIVE_BUDGET,
  HANDOFFS_ACTIVE_KEY,
  HANDOFFS_RECENT_BUDGET,
  HANDOFFS_RECENT_KEY,
  HANDOFFS_RECENT_LIMIT
} from './storage-migration'
import { normalizeCard } from './work-store'
import { OrcaTreeSource, homeChat } from './orca-tree'
import { windowsCliPaths } from './windows-cli'

export { buildTree, OrcaTreeSource, homeChat } from './orca-tree'
export type { TreeInput } from './orca-tree'

export const MAC_ORCA_BIN = '/Applications/Orca.app/Contents/Resources/bin/orca'
/** Overrides the CLI path (Linux installs live elsewhere). */
export const ORCA_BIN_ENV = 'CTX_DESK_ORCA_BIN'
/** orca.storage key of the chosen identity workspace selector. */
const IDENTITY_HOME_KEY = 'orca-identity-home'
/** orca.storage key of a manually entered `orca` path. */
const ORCA_BIN_KEY = 'orca-bin'
const LOCAL_TIMEOUT_MS = 15_000
const REMOTE_TIMEOUT_MS = 45_000
/** `worktree ps` reads agent state across every workspace; the owner measured ~7s remote. */
/** worker-start runs workspace setup before it answers (probe §6.4). */
const WORKER_START_TIMEOUT_MS = 120_000
export const POLL_MS = 20_000
export const STALL_MS = 30 * 60_000
/** Status events coalesce into one tree activity refresh. */
const TREE_REFRESH_MS = 2_000
const IDENTITY_KEY = 'orca-identity'
/** orca.storage key of the Run whose mailbox takes handoff replies. */
const IDENTITY_RUN_KEY = 'orca-identity-run'
/** Objective that marks a Run as Podpost's own, including its remote mirror. */
const RUN_OBJECTIVE = 'Podpost 交接回信'
const HANDOFFS_KEY = 'orca-handoffs'
export const MAX_DELIVERY_ATTEMPTS = 5
const DELIVERY_BACKOFF_BASE_MS = 20_000
const LOCAL: OrcaHost = { kind: 'local' }

type Rec = Record<string, unknown>
const rec = (value: unknown): Rec | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : null)
const recs = (value: unknown): Rec[] => (Array.isArray(value) ? value.map(rec).filter((item): item is Rec => item !== null) : [])
const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

export class OrcaBridgeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
  }
}

/** A failure against another machine names that machine and its workspace, so a local
 *  `No workspace matches` never reads as the remote answer. The CLI's own reason is kept. */
function targetError(host: OrcaHost, what: string, error: unknown): OrcaBridgeError {
  const code = error instanceof OrcaBridgeError ? error.code : 'cli_error'
  const why = error instanceof Error ? error.message : String(error)
  return new OrcaBridgeError(code, host.kind === 'remote' ? `在 ${host.environment} 上${what}：${why}` : why)
}

/** Orca's refusal when `--from` is not a live terminal or chat agent on this Orca. A closed
 *  identity tab produces it for `--on` mail; local mail names the dead sender as
 *  `terminal_not_found`. A missing recipient names that other terminal, so it is not ours. */
function deadIdentity(error: unknown, from: string): boolean {
  if (!(error instanceof OrcaBridgeError)) return false
  if (error.code === 'terminal_not_found') return error.message.includes(from)
  return error.code === 'invalid_argument' && /terminal or chat agent on this Orca/.test(error.message)
}

// ── CLI ──────────────────────────────────────────────────────────────────────

export type SpawnResult = { stdout: string; code: number | null; timedOut: boolean }
/** Test seam: runs `bin args`, killing it after `timeoutMs`. */
export type SpawnLike = (bin: string, args: string[], timeoutMs: number) => Promise<SpawnResult>
type SpawnOrca = (bin: string, args: string[], options: SpawnOptionsWithStdioTuple<'ignore', 'pipe', 'ignore'>) => {
  stdout: Readable
  kill(signal: NodeJS.Signals): boolean
  on(event: 'error', listener: () => void): unknown
  on(event: 'close', listener: (code: number | null) => void): unknown
}

/** Caller identity and default-target variables an Orca terminal sets: the plugin acts only as
 *  its own `--from` handle, and a command reaches a paired server only by its own `--environment`. */
const CALLER_ENV = ['ORCA_TERMINAL_HANDLE', 'ORCA_AGENT_SESSION_ID', 'ORCA_AGENT_SESSION_SPAWN_TOKEN', 'ORCA_STRUCTURED_SESSION', 'ORCA_ENVIRONMENT', 'ORCA_PAIRING_CODE', 'ORCA_REMOTE_PAIRING']

const windowsPaths = windowsCliPaths(win32)
const windowsExePath = (bin: string) => windowsPaths.absolute(bin) && win32.extname(bin).toLowerCase() === '.exe'
function regularFile(bin: string): boolean {
  try { return statSync(bin, { throwIfNoEntry: false })?.isFile() === true }
  catch { return false }
}

/** Real spawn, without the caller variables above. */
export const createOrcaSpawn = (spawnImpl: SpawnOrca = spawn, platform = process.platform, isFile = regularFile): SpawnLike =>
  (bin, args, timeoutMs) => new Promise((resolve, reject) => {
    const windows = platform === 'win32'
    if (windows && (!windowsExePath(bin) || !isFile(bin))) {
      reject(new OrcaBridgeError('orca_cli_missing', '请输入 Orca .exe 的完整路径'))
      return
    }
    const env = windows ? windowsPaths.environment(process.env, CALLER_ENV) : { ...process.env }
    for (const key of CALLER_ENV) delete env[key]
    let stdout = ''
    let timedOut = false
    let settled = false
    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ stdout, code, timedOut })
    }
    const child = spawnImpl(bin, args, { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => (stdout += chunk))
    child.on('error', () => finish(null))
    child.on('close', (code: number | null) => finish(code))
  })

export const nodeSpawn = createOrcaSpawn()

/** The first executable `name` on PATH, or null. */
export function findOnPath(name: string, env: Record<string, string | undefined> = process.env, exists: (path: string) => boolean = existsSync): string | null {
  for (const dir of (env.PATH ?? '').split(posix.delimiter)) {
    if (!dir) continue
    const candidate = posix.join(dir, name)
    if (exists(candidate)) return candidate
  }
  return null
}

export type OrcaBinLookup = {
  setting?: string
  env?: Record<string, string | undefined>
  exists?: (path: string) => boolean
  isFile?: (path: string) => boolean
  /** Test seams; real runs use the worker process's own paths. */
  execPath?: string
  resourcesPath?: string
  home?: string
  platform?: string
}

export type OrcaCandidate = { bin: string; source: OrcaCliInfo['source'] }

function windowsOrcaCandidates(options: OrcaBinLookup, env: NodeJS.ProcessEnv, execPath: string, resourcesPath: unknown, home: string): OrcaCandidate[] {
  const envPath = (key: string) => windowsPaths.unquote(windowsPaths.value(env, key) ?? '')
  const candidates: OrcaCandidate[] = []
  const seen = new Set<string>()
  function add(bin: string, source: OrcaCandidate['source']) {
    const path = win32.normalize(windowsPaths.unquote(bin))
    if (source !== 'setting' && !windowsPaths.absolute(path)) return
    const key = path.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ bin: path, source })
  }
  const setting = str(options.setting)
  if (setting) add(setting, 'setting')
  add(envPath('ORCA_CLI_COMMAND'), 'command')
  add(envPath(ORCA_BIN_ENV), 'env')
  if (typeof resourcesPath === 'string' && windowsPaths.absolute(resourcesPath)) add(win32.join(resourcesPath, 'bin', 'orca.exe'), 'derived')
  if (windowsPaths.absolute(execPath)) add(win32.join(win32.dirname(execPath), 'resources', 'bin', 'orca.exe'), 'derived')
  const local = envPath('LOCALAPPDATA') || win32.join(home, 'AppData', 'Local')
  if (windowsPaths.absolute(local)) add(win32.join(local, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'), 'app')
  for (const key of ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)']) {
    const dir = envPath(key)
    if (windowsPaths.absolute(dir)) add(win32.join(dir, 'Orca', 'resources', 'bin', 'orca.exe'), 'app')
  }
  for (const dir of windowsPaths.directories(env)) add(win32.join(dir, 'orca.exe'), 'path')
  return candidates
}

/** Ordered candidates. `orca-ide` comes before `orca`: on Linux `/usr/bin/orca` is often
 *  GNOME's Orca screen reader, so every candidate is identity-checked by the async resolver. */
export function orcaCandidates(options: OrcaBinLookup = {}): OrcaCandidate[] {
  const env = options.env ?? process.env
  const exists = options.exists ?? existsSync
  const execPath = options.execPath ?? process.execPath
  const resourcesPath = options.resourcesPath ?? (process as { resourcesPath?: unknown }).resourcesPath
  const home = options.home ?? homedir()
  if ((options.platform ?? process.platform) === 'win32') return windowsOrcaCandidates(options, env, execPath, resourcesPath, home)
  const list: OrcaCandidate[] = []
  const add = (value: string, source: OrcaCliInfo['source']): void => {
    const bin = value.trim()
    if (bin && !list.some((item) => item.bin === bin)) list.push({ bin, source })
  }
  const setting = str(options.setting)
  if (setting) add(setting, 'setting')
  // Orca sets this for its own terminals; only an absolute path is a CLI.
  const command = str(env.ORCA_CLI_COMMAND)
  if (command && (command.startsWith('/') || /^[A-Za-z]:[\\/]/.test(command))) add(command, 'command')
  const override = str(env[ORCA_BIN_ENV])
  if (override) add(override, 'env')
  // The worker is an Electron helper: resourcesPath points at Orca.app/Contents/Resources,
  // and the executable's own directory finds both Linux (resources/bin) and Mac layouts.
  if (typeof resourcesPath === 'string' && resourcesPath) add(posix.join(resourcesPath, 'bin', 'orca'), 'derived')
  if (execPath) {
    const dir = posix.dirname(execPath)
    add(posix.join(dir, 'resources', 'bin', 'orca'), 'derived')
    add(posix.join(dir, '..', 'Resources', 'bin', 'orca'), 'derived')
  }
  if (exists(MAC_ORCA_BIN)) add(MAC_ORCA_BIN, 'app')
  // Linux: prefer the IDE-specific names; `orca` itself is checked last.
  const ideOnPath = findOnPath('orca-ide', env, exists)
  if (ideOnPath) add(ideOnPath, 'path')
  add(posix.join(home, '.local', 'bin', 'orca-ide'), 'common')
  add('/usr/local/bin/orca-ide', 'common')
  add('/usr/bin/orca-ide', 'common')
  const onPath = findOnPath('orca', env, exists)
  // /usr/bin/orca is added last, after the identity check, even when PATH names it.
  if (onPath && onPath !== '/usr/bin/orca') add(onPath, 'path')
  add('/opt/Orca/resources/bin/orca', 'common')
  add('/opt/orca/resources/bin/orca', 'common')
  add('/usr/lib/orca/resources/bin/orca', 'common')
  add('/usr/local/bin/orca', 'common')
  add(posix.join(home, '.local', 'bin', 'orca'), 'common')
  // Last, and only after `status --json` proves it is not GNOME's screen reader.
  add('/usr/bin/orca', 'common')
  return list
}

export type OrcaProbeResult = { ok: boolean; reason?: string }

/** Runs `<bin> status --json` on a short budget; only a JSON object with an `ok` field is
 *  accepted, so a same-named non-Orca binary is rejected. */
export async function probeOrcaCli(bin: string, spawnImpl: SpawnLike = nodeSpawn, timeoutMs = 5_000): Promise<OrcaProbeResult> {
  try {
    const out = await spawnImpl(bin, ['status', '--json'], timeoutMs)
    if (out.timedOut) return { ok: false, reason: `status 超时（${timeoutMs / 1000}s）` }
    const doc = parseCliJson(out.stdout)
    if (!doc) return { ok: false, reason: '输出不是 JSON，不是 Orca 的命令行（可能是 GNOME 屏幕阅读器）' }
    if (typeof doc.ok !== 'boolean') return { ok: false, reason: 'JSON 里没有 ok 字段，不是 Orca 的命令行' }
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/** Probe results per path: opening settings twice must not re-run status. */
const ORCA_PROBES = new Map<string, Promise<OrcaProbeResult>>()

/** Drops the identity cache (the settings page's "test" does this per run). */
export function clearOrcaProbeCache(): void {
  ORCA_PROBES.clear()
}

function probeCached(bin: string, probe: (bin: string) => OrcaProbeResult | Promise<OrcaProbeResult>): Promise<OrcaProbeResult> {
  let pending = ORCA_PROBES.get(bin)
  if (!pending) {
    pending = Promise.resolve()
      .then(() => probe(bin))
      .catch((error) => ({ ok: false, reason: error instanceof Error ? error.message : String(error) }))
    ORCA_PROBES.set(bin, pending)
  }
  return pending
}

export type OrcaSkip = { bin: string; source: OrcaCliInfo['source']; reason: string }
export type OrcaManual = { bin: string; valid: boolean; reason?: string }
export type ResolvedOrcaCli = { info: OrcaCliInfo; skipped: OrcaSkip[]; manual?: OrcaManual }

/** First candidate whose `status --json` proves it is the Orca IDE CLI. Skipped candidates
 *  carry the reason (the settings page shows them). */
export async function resolveOrcaCli(options: OrcaBinLookup & {
  probe?: (bin: string) => OrcaProbeResult | Promise<OrcaProbeResult>
  force?: boolean
} = {}): Promise<ResolvedOrcaCli> {
  const exists = options.exists ?? existsSync
  const platform = options.platform ?? process.platform
  const isFile = options.isFile ?? regularFile
  const probe = options.probe ?? ((bin: string) => probeOrcaCli(bin))
  if (options.force) ORCA_PROBES.clear()
  const skipped: OrcaSkip[] = []
  let manual: OrcaManual | undefined
  for (const candidate of orcaCandidates(options)) {
    const setting = candidate.source === 'setting'
    if (platform === 'win32') {
      const fullExe = windowsExePath(candidate.bin)
      let file = false
      try { file = fullExe && isFile(candidate.bin) } catch { /* Try the next candidate. */ }
      if (!file) {
        if (setting) {
          const reason = fullExe ? '找不到可执行文件' : '请填写 .exe 的完整路径'
          manual = { bin: candidate.bin, valid: false, reason }
          skipped.push({ ...candidate, reason })
        }
        continue
      }
    }
    if (platform !== 'win32' && !exists(candidate.bin)) {
      if (setting) {
        manual = { bin: candidate.bin, valid: false, reason: '文件不存在' }
        skipped.push({ ...candidate, reason: '文件不存在' })
      }
      continue
    }
    const result = await probeCached(candidate.bin, probe)
    if (setting) {
      manual = result.ok ? { bin: candidate.bin, valid: true } : { bin: candidate.bin, valid: false, ...(result.reason ? { reason: result.reason } : {}) }
    }
    if (result.ok) {
      // Report the GNOME screen reader explicitly even though a valid candidate already won:
      // the settings page tells the person why /usr/bin/orca was skipped.
      if (platform === 'linux' && candidate.bin !== '/usr/bin/orca' && exists('/usr/bin/orca') && !skipped.some((item) => item.bin === '/usr/bin/orca')) {
        const shadow = await probeCached('/usr/bin/orca', probe)
        if (!shadow.ok) skipped.push({ bin: '/usr/bin/orca', source: 'common', reason: shadow.reason ?? '不是 Orca 的命令行' })
      }
      return { info: { bin: candidate.bin, source: candidate.source, found: true }, skipped, ...(manual ? { manual } : {}) }
    }
    skipped.push({ bin: candidate.bin, source: candidate.source, reason: result.reason ?? '不是 Orca 的命令行' })
  }
  return { info: { bin: 'orca', source: 'missing', found: false }, skipped, ...(manual ? { manual } : {}) }
}

/** The first candidate path, unvalidated; the bridge resolves and validates asynchronously. */
export function orcaBin(lookup: OrcaBinLookup = {}): string {
  const candidates = orcaCandidates(lookup)
  if ((lookup.platform ?? process.platform) === 'win32') return candidates.find(candidate => windowsExePath(candidate.bin))?.bin ?? ''
  return candidates[0]?.bin ?? 'orca'
}

/** The CLI's JSON document; tolerates noise around it. */
export function parseCliJson(stdout: string): Rec | null {
  const text = stdout.trim()
  try {
    return rec(JSON.parse(text))
  } catch {
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    try {
      return rec(JSON.parse(text.slice(start, end + 1)))
    } catch {
      return null
    }
  }
}

export class OrcaCli {
  constructor(private readonly spawnImpl: SpawnLike = nodeSpawn,
    private binPath: string = process.platform === 'win32' ? '' : orcaBin()) {}

  get bin(): string {
    return this.binPath
  }

  /** A path saved in settings overrides the environment and the app bundle. */
  setBin(bin: string): void {
    const value = bin.trim()
    if (value) this.binPath = value
  }

  /** Identity check for one path: <bin> status --json, short budget. */
  probe(bin = this.binPath): Promise<OrcaProbeResult> {
    return probeOrcaCli(bin, this.spawnImpl)
  }

  /** Runs one command with `--json` and returns its `result`. Success is the JSON `ok` only:
   *  some errors exit 0 (probe §7.3). */
  async run(args: string[], options: { remote?: boolean; timeoutMs?: number; bin?: string } = {}): Promise<Rec> {
    const timeoutMs = options.timeoutMs ?? (options.remote ? REMOTE_TIMEOUT_MS : LOCAL_TIMEOUT_MS)
    const label = args.slice(0, 2).join(' ')
    const out = await this.spawnImpl(options.bin ?? this.binPath, [...args, '--json'], timeoutMs)
    if (out.timedOut) throw new OrcaBridgeError('timeout', `orca ${label} 超时（${timeoutMs / 1000}s）`)
    const doc = parseCliJson(out.stdout)
    if (!doc) throw new OrcaBridgeError('bad_output', `orca ${label} 没有返回 JSON（exit ${out.code}）`)
    if (doc.ok !== true) {
      const error = rec(doc.error)
      throw new OrcaBridgeError(str(error?.code) || 'cli_error', str(error?.message) || `orca ${label} 失败`)
    }
    return rec(doc.result) ?? {}
  }
}

/** Long text goes through a temp file (`--body-file` / `--spec-file`), never shell quoting. */
async function withTempFile<T>(content: string, use: (path: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'ctx-desk-'))
  const path = join(dir, 'body.md')
  try {
    await writeFile(path, content, 'utf8')
    return await use(path)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

// ── Identity terminal ────────────────────────────────────────────────────────

export type KeyValueStore = { get(key: string): Promise<unknown>; set(key: string, value: JsonValue): Promise<void> }

/** CLI list/ps can include SSH and paired runtimes alongside local workspaces. */
function localRow(raw: Rec): boolean {
  const hosts = [raw.hostId, raw.host, rec(raw.environment)?.id, raw.environment]
    .filter((host): host is string => typeof host === 'string' && host !== '')
  return hosts.length > 0 && hosts.every(host => host === 'local')
}

type IdentityCandidate = OrcaIdentityInfo & { priority: number }

export class IdentityPicker {
  private cache: { at: number; items: OrcaIdentityInfo[] } | null = null
  private reading: Promise<OrcaIdentityInfo[]> | null = null
  private preparing: Promise<void> | null = null

  constructor(
    private readonly cli: OrcaCli,
    private readonly storage: KeyValueStore,
    private readonly log: (message: string) => void,
    private readonly now: () => number = Date.now,
    private readonly profileHome = homedir()
  ) {}

  async list(refresh = false): Promise<OrcaIdentityInfo[]> {
    if (!refresh && this.cache && this.now() - this.cache.at < 60_000) return this.cache.items
    this.reading ??= this.read().finally(() => { this.reading = null })
    return this.reading
  }

  private async read(): Promise<OrcaIdentityInfo[]> {
    const [ps, listed, projects] = await Promise.all([
      this.attempt(['worktree', 'ps']),
      this.attempt(['worktree', 'list', '--limit', '500']),
      this.attempt(['repo', 'list'])
    ])
    // A registered folder can look exactly like a Git worktree in both workspace lists.
    const folders = new Set(recs(projects?.repos).filter(repo => repo.kind === 'folder').map(repo => str(repo.id)))
    const rows = new Map<string, Rec>()
    for (const raw of [...recs(listed?.worktrees), ...recs(ps?.worktrees)]) {
      const id = str(raw.worktreeId) || str(raw.id)
      if (id && localRow(raw)) rows.set(id, { ...rows.get(id), ...raw })
    }
    const items: IdentityCandidate[] = []
    for (const [id, raw] of rows) {
      if (raw.isArchived === true || raw.isBare === true || rec(raw.git)?.isBare === true) continue
      const kind = str(raw.workspaceKind) || str(raw.kind)
      const repo = str(raw.repoId)
      const path = str(raw.path)
      const botHome = raw.botHome === true
      const folder = kind === 'folder' || kind === 'folder-workspace' || folders.has(repo) ||
        id.startsWith('folder:') || (!kind && !repo && !!path)
      const git = kind === 'git' || kind === 'worktree' || (!kind && !!repo && !!path)
      if (!botHome && !folder && !git) continue
      items.push({
        selector: `id:${id}`,
        name: str(raw.displayName) || str(raw.name) || win32.basename(path) || id,
        botHome,
        priority: botHome ? 0 : folder ? 1 : 2
      })
    }
    // With zero local workspaces Orca lists local under hostScope.omittedHostIds.
    if (!items.length && [ps, listed].some(doc => !Array.isArray(doc?.worktrees) || doc.truncated === true)) {
      throw new OrcaBridgeError('workspace_discovery_failed', '未能完整读取本机工作区，请检查 Orca 连接后重试')
    }
    items.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name) || a.selector.localeCompare(b.selector))
    const sorted = items.map(({ priority, ...item }) => item)
    this.cache = { at: this.now(), items: sorted }
    return sorted
  }

  /** Only an explicit handoff may register a workspace for its local reply terminal. */
  async prepareSubmission(): Promise<void> {
    if (await this.current()) return
    this.preparing ??= this.registerIfEmpty().finally(() => { this.preparing = null })
    return this.preparing
  }

  private async registerIfEmpty(): Promise<void> {
    if (await this.current(true)) return
    const path = join(this.profileHome, '.podpost', 'Podpost 本地回执')
    await mkdir(path, { recursive: true, mode: 0o700 })
    // Orca deduplicates repo add by path. Re-read even on failure (e.g. a lost reply).
    let failure: unknown
    try {
      await this.cli.run(['repo', 'add', '--kind', 'folder', '--path', path])
    } catch (error) { failure = error }
    if (await this.current(true)) return
    throw failure ?? new OrcaBridgeError('no_identity_workspace', '已注册 Podpost 本地回执目录，但 Orca 尚未列出工作区，请重试')
  }

  /** Keep a valid saved selection, otherwise prefer a bot home, a folder, then Git. */
  async current(refresh = false): Promise<OrcaIdentityInfo | null> {
    const items = await this.list(refresh)
    const saved = str(await this.storage.get(IDENTITY_HOME_KEY))
    const chosen = items.find((item) => item.selector === saved) ?? items[0] ?? null
    if (chosen && chosen.selector !== saved) await this.storage.set(IDENTITY_HOME_KEY, chosen.selector)
    return chosen
  }

  /** Switches the identity workspace after checking it still exists. */
  async choose(selector: string): Promise<OrcaIdentityInfo> {
    const items = await this.list(true)
    const chosen = items.find((item) => item.selector === selector)
    if (!chosen) throw new OrcaBridgeError('invalid_params', '该工作区不在可用的本机工作区列表中')
    await this.storage.set(IDENTITY_HOME_KEY, chosen.selector)
    return chosen
  }

  private async attempt(args: string[]): Promise<Rec | null> {
    try {
      return await this.cli.run(args)
    } catch (error) {
      this.log(`orca identity: ${args.slice(0, 2).join(' ')} failed: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }
}

/** One kept-open terminal in the chosen workspace; its handle is every `--from` and
 *  `check --terminal`. A stored handle is reused while it is live, so restarts do not
 *  pile up tabs (probe §7.9). */
export class OrcaIdentity {
  private pending: Promise<string> | null = null
  private runPending: Promise<string> | null = null

  constructor(
    private readonly cli: OrcaCli,
    private readonly storage: KeyValueStore,
    private readonly home: () => Promise<string | null>
  ) {}

  handle(): Promise<string> {
    this.pending ??= this.ensure().catch((error) => {
      this.pending = null
      throw error
    })
    return this.pending
  }

  /** A handle that is live right now. `send --on <server>` refuses mail from a terminal that
   *  closed since it was cached ("needs a terminal or chat agent on this Orca to receive the
   *  replies"), so a send verifies the handle and replaces a dead terminal first. */
  async live(): Promise<string> {
    const handle = await this.handle()
    const home = await this.home()
    if (home && (await this.alive(handle, home))) return handle
    this.forget()
    return this.handle()
  }

  /** The Run this terminal owns. Orca addresses handoff replies to the sender's Run, not to
   *  the terminal's own mailbox, so the plugin binds a Podpost Run once and reads it by id. */
  run(): Promise<string> {
    this.runPending ??= this.ensureRun().catch((error) => {
      this.runPending = null
      throw error
    })
    return this.runPending
  }

  /** The Run that currently holds this terminal's mail. A remote send mirrors the Podpost
   *  Run on the paired server under a new id, and its replies and worker_done land on that
   *  mirror; `run-current` names it. A current Run that is not ours is never read. */
  currentRun(): Promise<string> {
    return this.current().catch(async () => this.run())
  }

  private async current(): Promise<string> {
    const handle = await this.handle()
    const cur = await this.cli.run(['orchestration', 'run-current', '--from', handle])
    const id = str(cur.runId)
    if (id && str(cur.objective) === RUN_OBJECTIVE) return id
    return this.run()
  }

  /** Re-verify on next use, e.g. after the terminal was closed by hand or the workspace changed. */
  forget(): void {
    this.pending = null
    this.runPending = null
  }

  private async ensure(): Promise<string> {
    const home = await this.home()
    if (!home) throw new OrcaBridgeError('no_identity_workspace', '本机尚无可用回信工作区，请先手动提交一次交接或打开本地工作区')
    const saved = str(await this.storage.get(IDENTITY_KEY))
    if (saved && (await this.alive(saved, home))) return saved
    const created = await this.cli.run(['terminal', 'create', '--worktree', home, '--title', 'Podpost', '--keep-open'])
      .catch((error) => {
        const why = error instanceof Error ? error.message : String(error)
        throw new OrcaBridgeError('identity_failed', `身份终端创建失败（${home}）：${why}`)
      })
    const handle = str(rec(created.terminal)?.handle)
    if (!handle) throw new OrcaBridgeError('bad_output', 'terminal create 没有返回 handle')
    await this.storage.set(IDENTITY_KEY, handle)
    return handle
  }

  private async ensureRun(): Promise<string> {
    const handle = await this.handle()
    const saved = str(await this.storage.get(IDENTITY_RUN_KEY))
    if (saved) {
      try {
        await this.useRun(saved, handle)
        return saved
      } catch (error) {
        // The Run was removed on this machine: fall through and make a new one.
        if (!(error instanceof OrcaBridgeError)) throw error
      }
    }
    const created = await this.cli.run(['orchestration', 'run-create', '--from', handle, '--objective', RUN_OBJECTIVE])
    const id = str(rec(created)?.runId) || str(rec(rec(created)?.run)?.id)
    if (!id) throw new OrcaBridgeError('bad_output', 'run-create 没有返回 runId')
    // A create answers with the new Run, but the terminal only routes later mail to it
    // after it is made current, so bind it explicitly too.
    await this.useRun(id, handle)
    await this.storage.set(IDENTITY_RUN_KEY, id)
    return id
  }

  private useRun(id: string, handle: string): Promise<Rec> {
    return this.cli.run(['orchestration', 'run-use', '--id', id, '--from', handle])
  }

  /** A failed list throws instead of answering false: Orca being down must not spawn a new tab. */
  private async alive(handle: string, home: string): Promise<boolean> {
    const listed = await this.cli.run(['terminal', 'list', '--worktree', home])
    return recs(listed.terminals).some((terminal) => terminal.handle === handle && terminal.connected !== false)
  }
}

// ── Handoffs ─────────────────────────────────────────────────────────────────

/** A stored handoff plus what only the worker needs to track it. */
export type HandoffEntry = {
  owner: string
  handoff: OrcaHandoff
  /** worker: its structworker handle, to match its mail. */
  terminal?: string
  /** worker: when an escalation about it arrived. */
  escalatedAt?: number
  /** worker: the worker_done body, its result; the transcript is the fallback. */
  report?: string
  /** True once the result was sent back or drafted: never twice. */
  delivered?: boolean
  /** Deterministic UUIDv5 delivery id bound on handoff creation. */
  deliveryId?: string
  /** Explicit delivery lifecycle state. */
  deliveryState?: 'pending' | 'delivered' | 'failed'
  /** Number of failed auto-delivery attempts (capped at MAX_DELIVERY_ATTEMPTS). */
  deliveryAttempts?: number
  /** Earliest timestamp (ms) for the next auto-delivery retry. */
  nextDeliveryAt?: number
  /** Verified when dispatched, before a long job can outlive the inbox transcript. */
  incomingCard?: true
  /** A successful context delivery still needs its local card marked. */
  markPending?: boolean
}

function isEntryActive(entry: HandoffEntry): boolean {
  if (entry.delivered || entry.deliveryState === 'failed' || entry.deliveryState === 'delivered') return false
  if (entry.handoff.roomId) return true
  return entry.handoff.mode !== 'context' && (!['done', 'failed'].includes(entry.handoff.state) || !!entry.handoff.result)
}

function compactActiveEntry(entry: HandoffEntry): HandoffEntry {
  const next: HandoffEntry = { ...entry, handoff: { ...entry.handoff } }
  // Never store the same body twice in both `report` and `handoff.result`.
  if (next.handoff.result && next.report) delete next.report
  if (typeof next.handoff.error === 'string' && Buffer.byteLength(next.handoff.error, 'utf8') > 2048) {
    next.handoff.error = truncateUtf8(next.handoff.error, 2048)
  }
  return next
}

function pruneActiveEntries(entries: HandoffEntry[]): HandoffEntry[] | null {
  if (!entries.length) return null
  // First strip large cached result/report bodies from active entries if they threaten the 64 KiB budget.
  let shrunk = false
  const trimmed = entries.map(entry => {
    const h = { ...entry.handoff }
    const next: HandoffEntry = { ...entry, handoff: h }
    if (typeof next.report === 'string' && Buffer.byteLength(next.report, 'utf8') > 1024) {
      next.report = truncateUtf8(next.report, 1024)
      shrunk = true
    }
    if (typeof h.result === 'string' && Buffer.byteLength(h.result, 'utf8') > 4096) {
      h.result = truncateUtf8(h.result, 4096)
      shrunk = true
    }
    return next
  })
  if (shrunk) return trimmed
  if (entries.length > 1) return entries.slice(1)
  return null
}

/** Handoff entries split into Tier 1 active (`handoffs:active:v2` <= 64 KiB) and
 *  Tier 2 recent compact summaries (`handoffs:recent:v2` <= 32 KiB); writes run one at a time. */
export class HandoffStore {
  private tail: Promise<unknown> = Promise.resolve()

  constructor(private readonly storage: KeyValueStore, private readonly log?: (message: string) => void) {}

  async list(): Promise<HandoffEntry[]> {
    await this.tail
    const { active, recent } = await this.readBuckets()
    const merged = new Map<string, HandoffEntry>()
    for (const item of recent) merged.set(item.handoff.id, item)
    for (const item of active) merged.set(item.handoff.id, item)
    return [...merged.values()]
  }

  put(entry: HandoffEntry): Promise<void> {
    const write = this.tail.then(async () => {
      const { active, recent } = await this.readBuckets()
      const nextActive = active.filter(item => item.handoff.id !== entry.handoff.id)
      const nextRecent = recent.filter(item => item.handoff.id !== entry.handoff.id)
      if (isEntryActive(entry)) {
        nextActive.push(compactActiveEntry(entry))
      } else {
        nextRecent.unshift(compactCompletedHandoff(entry))
      }
      nextRecent.sort((a, b) => (b.handoff.updatedAt ?? b.handoff.at) - (a.handoff.updatedAt ?? a.handoff.at))
      const cappedRecent = nextRecent.slice(0, HANDOFFS_RECENT_LIMIT)

      await putCriticalJson(this.storage, HANDOFFS_ACTIVE_KEY, nextActive, {
        maxBytes: HANDOFFS_ACTIVE_BUDGET,
        prune: pruneActiveEntries
      })
      await putBestEffortCache(this.storage, HANDOFFS_RECENT_KEY, cappedRecent, {
        maxBytes: HANDOFFS_RECENT_BUDGET,
        evict: list => (list.length > 0 ? list.slice(0, list.length - 1) : null),
        log: this.log
      })
    })
    this.tail = write.catch(() => {})
    return write
  }

  private normalizeEntries(stored: unknown): HandoffEntry[] {
    const entries = Array.isArray(stored) ? (stored as HandoffEntry[]).filter(item => rec(item)?.handoff) : []
    // Earlier versions stored provider replies wrapped by Orca as successful results.
    for (const { handoff } of entries) {
      if (handoff.state !== 'done' || !handoff.result) continue
      const kind = replyFailure(handoff.result)
      if (kind === 'other') continue
      handoff.state = 'failed'
      handoff.failureKind = kind
      handoff.error = handoff.result
      delete handoff.result
    }
    return entries
  }

  private async readBuckets(): Promise<{ active: HandoffEntry[]; recent: HandoffEntry[] }> {
    const [rawActive, rawRecent] = await Promise.all([
      this.storage.get(HANDOFFS_ACTIVE_KEY).catch(() => null),
      this.storage.get(HANDOFFS_RECENT_KEY).catch(() => null)
    ])
    if (rawActive !== null || rawRecent !== null) {
      return {
        active: this.normalizeEntries(rawActive),
        recent: this.normalizeEntries(rawRecent)
      }
    }
    // Transparent fallback for direct unit tests or pre-migration storage.
    const legacy = this.normalizeEntries(await this.storage.get(HANDOFFS_KEY).catch(() => null))
    const active: HandoffEntry[] = []
    const recent: HandoffEntry[] = []
    for (const entry of legacy) {
      if (isEntryActive(entry)) active.push(entry)
      else recent.push(entry)
    }
    return { active, recent }
  }
}

export type HandoffInput = CardHandoffInput & Pick<OrcaHandoff, 'roomId' | 'replyToMessageId' | 'botTriggerId' | 'senderBotId'>

function handoffMode(input: HandoffInput, kind: OrcaHandoff['target']['kind']) {
  if (input.kbSource) return str(input.replyToPeer) ? 'process' : input.mode ?? 'context'
  return input.mode ?? defaultHandoffMode(input.card, kind === 'agent')
}

export function handoffText(me: string, input: HandoffInput, kind: OrcaHandoff['target']['kind']): string {
  if (input.roomId && input.botTriggerId) return input.card.content.slice(0, HANDOFF_CARD_LIMIT)
  const mode = handoffMode(input, kind)
  if (input.kbSource) {
    const completion = mode === 'context' ? '这是补充上下文，无需回复 Podpost。' : kind === 'worker'
      ? '完成后请发送 worker_done，并把完整结果写入 --body。'
      : '完成后请直接回复这条消息（orca orchestration reply --id <本消息 id>），附上完整结果。'
    return kbHandoffText(input, input.kbSource, completion)
  }
  const card = normalizeCard(input.card)
  if (mode === 'context') {
    return contextText(card, input.threadId, input.note)
  }
  const note = str(input.note)
  return [
    `这是 ${me} 通过 Podpost 交给你的一张卡片，来源同事：${input.threadId}。`,
    ...(note ? [`${me} 的附言：${note}`] : []),
    '',
    '## 卡片',
    `标题：${card.title}`,
    `类型：${card.kind === 'todo' ? '代办' : '信息'}`,
    ...(card.tags.length ? [`标签：${card.tags.join('、')}`] : []),
    '',
    truncateTerminalText(card.content.trim(), HANDOFF_CARD_LIMIT),
    ...(card.tags.length || card.content.trim() ? [] : [`（${me} 只给了标题，没有正文。）`]),
    '',
    '## 做完之后',
    kind !== 'worker'
      ? `请直接回复这条消息（orca orchestration reply --id <本消息 id>），把完整结果正文写在回复里，不要只写摘要。Podpost 会把结果交给 ${me}，由 ${me} 决定是否发回给 ${input.threadId}；不要直接联系 ${input.threadId}。`
      : `必须发送 worker_done（用 Orca 给你的 worker_done 命令），并把完整的最终结果正文写进 --body，不要只写摘要；不发 worker_done，这项工作会一直停在未完成。Podpost 会把结果交给 ${me}，由 ${me} 决定是否发回给 ${input.threadId}；不要直接联系 ${input.threadId}。`
  ].join('\n')
}

/** Last assistant text of a `worker-read` transcript: the worker's final answer. */
export function transcriptResult(read: Rec): string {
  const messages = recs(rec(read.transcript)?.messages)
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role !== 'assistant') continue
    const text = recs(message.blocks)
      .filter((block) => block.type === 'text')
      .map((block) => str(block.text))
      .filter(Boolean)
      .join('\n\n')
    if (text) return text
  }
  return ''
}

type Mail = { id: string; type: string; from: string; thread: string; body: string }
function toMail(raw: Rec): Mail {
  return {
    id: str(raw.id),
    type: str(raw.type),
    from: str(raw.from_handle) || str(raw.from),
    thread: str(raw.thread_id) || str(raw.threadId) || str(raw.for) || str(raw.inReplyTo),
    body: typeof raw.body === 'string' ? raw.body.trim() : ''
  }
}

const FAILED = new Set(['failed', 'stopped', 'cancelled', 'canceled', 'abandoned'])

export type BridgeDeps = {
  cli: OrcaCli
  storage: KeyValueStore
  home?: string
  now?: () => number
  log: (message: string) => void
  /** The signed-in username, or null. */
  me: () => string | null
  publishStatus?: (owner: string, handoff: OrcaHandoff, resultDelivered: boolean) => Promise<void>
  changed: (handoff: OrcaHandoff) => void
  /** A thread status line visible to me only. */
  systemLine: (threadId: string, text: string) => Promise<void>
  /** Sends a real result back (autoSend) or files it as a draft. */
  markHandled: (owner: string, id: string) => Promise<void>
  isIncomingCard?: (owner: string, peer: string, id: string) => boolean
  deliver: (owner: string, handoff: OrcaHandoff, incomingCard?: boolean, deliveryId?: string) => Promise<void>
  /** Fallback called after MAX_DELIVERY_ATTEMPTS auto-return failures to file a manual draft. */
  deliverFallbackDraft?: (owner: string, handoff: OrcaHandoff, reason: string) => Promise<void>
  /** Test seam: base backoff (ms) between auto-return delivery retries. */
  deliveryBackoffMs?: number
  /** The cached tree changed: background activity landed, or a refresh rebuilt it. */
  treeChanged?: (tree: OrcaTree) => void
  /** Test seam: identity-probe a CLI candidate instead of spawning it. */
  probeOrca?: (bin: string) => Promise<OrcaProbeResult>
}

export class OrcaBridge {
  readonly identity: OrcaIdentity
  /** Local workspaces that can host the identity terminal. */
  readonly homes: IdentityPicker
  readonly trees: OrcaTreeSource
  readonly store: HandoffStore
  private readonly now: () => number
  /** In-memory guard preventing same-process re-delivery even if storage.set fails after deliver(). */
  private readonly deliveredIds = new Set<string>()
  private timer: ReturnType<typeof setInterval> | null = null
  private polling: Promise<void> | null = null
  /** Coalesces status bursts into one activity refresh. */
  private treeTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly deps: BridgeDeps) {
    this.now = deps.now ?? Date.now
    this.homes = new IdentityPicker(deps.cli, deps.storage, deps.log, this.now, deps.home)
    this.identity = new OrcaIdentity(deps.cli, deps.storage, async () => (await this.homes.current())?.selector ?? null)
    // The tree's `self` marker needs the identity workspace, which is chosen asynchronously;
    // it stays unmarked until the settings page or a handoff has picked one.
    this.trees = new OrcaTreeSource(deps.cli, '', this.now, deps.log, deps.treeChanged ?? (() => {}))
    this.store = new HandoffStore(deps.storage, deps.log)
  }

  /** Applies a saved CLI path, picks the identity workspace and opens its terminal; the
   *  tracking timer starts only if work is unfinished. */
  start(): void {
    void this.startIdentity()
    void this.ensurePolling()
    void this.store.list().then(async entries => {
      for (const entry of entries) if (entry.markPending) await this.finishMark(entry)
    }).catch(error => this.deps.log(`orca restore card mark: ${String(error)}`))
  }

  private async startIdentity(): Promise<void> {
    try {
      await this.binInfo()
      const home = await this.homes.current()
      if (!home) {
        this.deps.log('orca identity: 本机尚无可用回信工作区')
        return
      }
      await this.identity.handle()
    } catch (error) {
      this.deps.log(`orca identity: ${String(error)}`)
    }
  }

  /** The CLI in effect: a saved path wins, then the process-derived install locations. */
  private async binInfo(force = false): Promise<ResolvedOrcaCli> {
    const setting = str(await this.deps.storage.get(ORCA_BIN_KEY))
    const resolved = await resolveOrcaCli({
      setting,
      probe: (bin) => this.deps.probeOrca?.(bin) ?? this.deps.cli.probe(bin),
      force
    })
    if (resolved.info.found && resolved.info.bin !== this.deps.cli.bin) this.deps.cli.setBin(resolved.info.bin)
    return resolved
  }

  /** Identity workspace and CLI path, for the settings page. */
  async settings(): Promise<OrcaSettings> {
    const resolved = await this.binInfo()
    let discoveryError: string | undefined
    const workspaces = await this.homes.list(true).catch(error => {
      if (!(error instanceof OrcaBridgeError) || error.code !== 'workspace_discovery_failed') throw error
      discoveryError = error.message
      return []
    })
    const saved = await this.savedHome()
    const chosen = workspaces.find((item) => item.selector === saved) ?? workspaces[0] ?? null
    return {
      identity: chosen,
      ...(discoveryError && { error: discoveryError }),
      workspaces,
      cli: resolved.info,
      ...(resolved.skipped.length ? { skipped: resolved.skipped } : {}),
      ...(resolved.manual ? { manual: resolved.manual } : {})
    }
  }

  /** Runs `orca status --json` and reports its result verbatim, for the settings page. */
  async testCli(): Promise<{ ok: boolean; command: string; output: string }> {
    const resolved = await this.binInfo(true)
    const bin = resolved.info.found ? resolved.info.bin : resolved.manual?.bin ?? resolved.info.bin
    const command = `${bin} status --json`
    if (!resolved.info.found) {
      if (resolved.manual && !resolved.manual.valid) {
        return { ok: false, command, output: `手填路径未通过校验：${resolved.manual.reason ?? '不是 Orca 的命令行'}` }
      }
      if (!resolved.manual) return { ok: false, command, output: '找不到 orca 命令行' }
    }
    try {
      return { ok: true, command, output: JSON.stringify(await this.deps.cli.run(['status'], { timeoutMs: 5_000, bin })).slice(0, 4000) }
    } catch (error) {
      return { ok: false, command, output: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Chooses the identity workspace and/or a path to the `orca` CLI. */
  async saveSettings(input: { workspace?: string; bin?: string }): Promise<{ ok: true }> {
    const bin = str(input.bin)
    if (bin) {
      await this.deps.storage.set(ORCA_BIN_KEY, bin)
      this.deps.cli.setBin(bin)
    }
    const workspace = str(input.workspace)
    if (workspace) {
      await this.homes.choose(workspace)
      this.identity.forget()
    }
    return { ok: true }
  }

  private async savedHome(): Promise<string> {
    return str(await this.deps.storage.get(IDENTITY_HOME_KEY))
  }

  stop(): void {
    this.stopPolling()
    if (this.treeTimer) clearTimeout(this.treeTimer)
    this.treeTimer = null
  }

  /** True while at least one handoff still needs watching. */
  private async hasOpen(): Promise<boolean> {
    return (await this.store.list()).some((entry) => this.open(entry))
  }

  private open(entry: HandoffEntry): boolean {
    if (entry.delivered || entry.deliveryState === 'failed' || entry.deliveryState === 'delivered' || this.deliveredIds.has(entry.handoff.id)) {
      return false
    }
    // A failed handoff that still has a report must stay open until it is delivered.
    if (entry.handoff.roomId) return true
    return entry.handoff.mode !== 'context' && (!['done', 'failed'].includes(entry.handoff.state) || !!entry.handoff.result)
  }

  /** Starts the 20s fallback heartbeat when an unfinished handoff exists; otherwise stops it. */
  private async ensurePolling(): Promise<void> {
    if (!(await this.hasOpen())) this.stopPolling()
    else this.startPolling()
  }

  private startPolling(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.poll(), POLL_MS)
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  private stopPolling(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** agent.status.changed: poll now when the event names a tracked worker, and flag the tree
   *  as stale (one activity refresh per burst). */
  noteStatus(terminalId?: string): void {
    this.scheduleTreeRefresh()
    if (!terminalId) return
    void this.store.list().then(async (entries) => {
      if (!entries.some((entry) => entry.terminal === terminalId && this.open(entry))) return
      this.startPolling()
      await this.poll()
    }).catch((error) => this.deps.log(`orca status: ${String(error)}`))
  }

  /** Status events arrive in bursts; one activity refresh covers them. */
  private scheduleTreeRefresh(): void {
    if (this.treeTimer) return
    this.treeTimer = setTimeout(() => {
      this.treeTimer = null
      void this.trees.refreshActivity().catch((error) => this.deps.log(`orca tree refresh: ${String(error)}`))
    }, TREE_REFRESH_MS)
    ;(this.treeTimer as { unref?: () => void }).unref?.()
  }

  /** True while the fallback heartbeat runs: only unfinished handoffs keep it alive. */
  get tracking(): boolean {
    return this.timer !== null
  }

  /** The hierarchy; a missing or failing CLI is reported instead of an empty tree. */
  async tree(refresh = false): Promise<OrcaTree> {
    const { info } = await this.binInfo()
    if (!info.found) {
      throw new OrcaBridgeError('orca_cli_missing', `找不到 orca 命令行（尝试：${info.bin}）。到设置页填写 orca 路径。`)
    }
    const tree = await this.trees.get(refresh)
    if (!tree.bots.length && !tree.unowned.length) {
      try {
        await this.deps.cli.run(['status'])
      } catch (error) {
        throw new OrcaBridgeError('orca_cli_failed', `orca status 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return tree
  }

  async handoffs(): Promise<OrcaHandoff[]> {
    const me = this.deps.me()
    return (await this.store.list()).filter((entry) => entry.owner === me).map((entry) => entry.handoff).sort((a, b) => b.at - a.at)
  }

  /** Whether a direct handoff can start now: Orca needs a live terminal or chat agent on
   *  this machine as the sender. The confirm dialog asks first, so a refused send never
   *  turns one confirmation into two. */
  async canHandoff(): Promise<{ ok: boolean; reason?: string }> {
    try {
      if (await this.homes.current()) await this.identity.live()
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  /** One send with a live identity handle; rebuilt once when Orca answers that no terminal on
   *  this Orca can receive the replies (the identity tab was closed since it was cached). */
  private async withIdentity<T>(run: (from: string) => Promise<T>, provision = true): Promise<T> {
    if (provision) await this.homes.prepareSubmission()
    const from = await this.identity.live()
    try {
      return await run(from)
    } catch (error) {
      if (!deadIdentity(error, from)) throw error
      this.identity.forget()
      return run(await this.identity.live())
    }
  }

  async handoffBot(input: HandoffInput & { bot: string; host: OrcaHost; chat?: string }): Promise<OrcaHandoff> {
    const bot = str(input.bot)
    if (!bot) throw new OrcaBridgeError('invalid_params', '请选择 bot')
    const { me, title } = this.validate(input)
    const host: OrcaHost = input.host?.kind === 'remote' && str(input.host.environment) ? { kind: 'remote', environment: str(input.host.environment) } : LOCAL
    const pick = await this.targetChat(bot, host, str(input.chat))
    const where = pick.chat
      ? `bot ${bot} 的${pick.home ? '主对话' : '会话'}${pick.title ? `「${pick.title}」` : ` ${pick.chat}`}`
      : `bot ${bot} 的新会话`
    const on = host.kind === 'remote' ? ['--on', host.environment] : []
    const chatArgs = pick.chat ? ['--chat', pick.chat] : pick.newChat ? ['--chat', 'new'] : []
    const sent = await withTempFile(handoffText(me, input, 'bot'), (file) =>
      this.withIdentity((from) => {
        if (input.roomId && this.deps.me() !== me) throw new OrcaBridgeError('conflict', '账号已切换')
        return this.deps.cli.run(
          ['orchestration', 'send', '--from', from, '--to', `bot:${bot}`, '--type', 'handoff', ...chatArgs, '--subject', title, '--body-file', file, ...on],
          { remote: host.kind === 'remote' }
        )
      }, !input.roomId)
    ).catch((error) => {
      // Name the target the person picked: a refused chat must never read as a new one.
      const why = error instanceof Error ? error.message : String(error)
      throw new OrcaBridgeError(error instanceof OrcaBridgeError ? error.code : 'cli_error', `${host.kind === 'remote' ? `在 ${host.environment} 上` : ''}发到 ${where}失败：${why}`)
    })
    const ref = str(sent.messageId)
    if (!ref) throw new OrcaBridgeError('bad_output', 'send 没有返回 messageId')
    return this.record(
      { owner: me, handoff: this.newHandoff(input, title, { kind: 'bot', bot, host, ...(pick.chat ? { chat: pick.chat } : {}) }, ref) },
      `已把「${title}」交给 ${where}`
    )
  }

  /** Where a bot handoff lands: the chat the person picked, else the bot's Home chat, else —
   *  only for a bot with no chat at all — a new one. An unreadable chat list leaves `--chat`
   *  out so Orca's own default (the Home chat) decides, and the caller says so. */
  private async targetChat(bot: string, host: OrcaHost, picked: string): Promise<{ chat: string; title: string; home: boolean; newChat: boolean }> {
    if (picked) return { chat: picked, title: '', home: false, newChat: false }
    const chats = await this.trees.chatsOf(host, bot).catch(() => null)
    if (chats === null) return { chat: '', title: '', home: false, newChat: false }
    const home = homeChat(chats)
    if (home) return { chat: home.id, title: home.home ? home.title : '', home: home.home, newChat: false }
    return { chat: '', title: '', home: false, newChat: true }
  }

  /** Hands a card to one existing agent session by its Orca handle. The reply lands in
   *  the identity mailbox and is tracked like a bot reply. */
  async handoffAgent(input: HandoffInput & { handle: string; workspaceName: string; agent: string; host: OrcaHost }): Promise<OrcaHandoff> {
    const handle = str(input.handle)
    const agent = str(input.agent)
    if (!handle) throw new OrcaBridgeError('invalid_params', '这个 agent 没有可寻址的 handle')
    if (!agent) throw new OrcaBridgeError('invalid_params', '缺少 agent 类型')
    const { me, title } = this.validate(input)
    const host: OrcaHost = input.host?.kind === 'remote' && str(input.host.environment) ? { kind: 'remote', environment: str(input.host.environment) } : LOCAL
    const on = host.kind === 'remote' ? ['--on', host.environment] : []
    const workspaceName = str(input.workspaceName) || handle
    const sent = await withTempFile(handoffText(me, input, 'agent'), (file) =>
      this.withIdentity((from) =>
        this.deps.cli.run(
          ['orchestration', 'send', '--from', from, '--to', handle, '--type', 'handoff', '--subject', title, '--body-file', file, ...on],
          { remote: host.kind === 'remote' }
        )
      )
    ).catch((error) => {
      throw targetError(host, `把卡片交给 ${agent}（${workspaceName}）失败`, error)
    })
    const ref = str(sent.messageId)
    if (!ref) throw new OrcaBridgeError('bad_output', 'send 没有返回 messageId')
    return this.record(
      { owner: me, handoff: this.newHandoff(input, title, { kind: 'agent', handle, workspaceName, agent, host }, ref) },
      `已把「${title}」交给 ${agent}（${workspaceName}）`
    )
  }

  async startWorker(input: HandoffInput & { workspace: string; workspaceName: string; agent: string; host?: OrcaHost }): Promise<OrcaHandoff> {
    const workspace = str(input.workspace)
    const agent = str(input.agent)
    if (!workspace) throw new OrcaBridgeError('invalid_params', '请选择工作区')
    if (!agent) throw new OrcaBridgeError('invalid_params', '请选择 agent')
    const { me, title } = this.validate(input)
    const host: OrcaHost = input.host?.kind === 'remote' && str(input.host.environment) ? { kind: 'remote', environment: str(input.host.environment) } : LOCAL
    const on = host.kind === 'remote' ? ['--on', host.environment] : []
    const workspaceName = str(input.workspaceName) || workspace
    const started = await withTempFile(handoffText(me, input, 'worker'), (file) =>
      this.withIdentity((from) =>
        this.deps.cli.run(
          ['orchestration', 'worker-start', '--from', from, '--worktree', workspace, '--agent', agent, '--task-title', title, '--spec-file', file, ...on],
          { timeoutMs: WORKER_START_TIMEOUT_MS, remote: host.kind === 'remote' }
        )
      )
    ).catch((error) => {
      throw targetError(host, `给「${workspaceName}」起 ${agent} worker 失败`, error)
    })
    const ref = str(started.dispatchId)
    if (!ref) throw new OrcaBridgeError('bad_output', 'worker-start 没有返回 dispatchId')
    const terminal = str(started.terminal)
    const target = { kind: 'worker' as const, workspace, workspaceName, agent, ...(host.kind === 'remote' ? { host } : {}) }
    return this.record(
      { owner: me, handoff: this.newHandoff(input, title, target, ref), ...(terminal ? { terminal } : {}) },
      `已在 ${workspaceName} 起了 ${agent} worker 处理「${title}」`
    )
  }

  /** One tracking pass over open handoffs; overlapping calls share it. */
  poll(): Promise<void> {
    this.polling ??= this.pass()
      .catch((error) => this.deps.log(`orca poll: ${String(error)}`))
      .then(async () => {
        if (!(await this.hasOpen())) this.stopPolling()
      })
      .finally(() => (this.polling = null))
    return this.polling
  }

  private validate(input: HandoffInput): { me: string; title: string } {
    const me = this.deps.me()
    if (!me) throw new OrcaBridgeError('conflict', '请先在设置中填写用户名')
    if (!input.kbSource && !str(input.threadId)) throw new OrcaBridgeError('invalid_params', '缺少卡片所属对话')
    if (input.kbSource && ![input.kbSource.bankId, input.kbSource.bankName, input.kbSource.docId, input.kbSource.docTitle].every(str)) {
      throw new OrcaBridgeError('invalid_params', '缺少知识库或文档来源')
    }
    const card = input.card ? normalizeCard(input.card) : null
    if (!card?.title || !card.content) throw new OrcaBridgeError('invalid_params', '卡片缺少标题或正文')
    return { me, title: card.title }
  }

  private newHandoff(input: HandoffInput, cardTitle: string, target: OrcaHandoff['target'], ref: string): OrcaHandoff {
    const at = this.now()
    const mode = handoffMode(input, target.kind)
    const replyToPeer = input.kbSource && str(input.replyToPeer)
    return {
      mode,
      id: `oh_${at.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      ...(input.roomId && { roomId: input.roomId, replyToMessageId: input.replyToMessageId, botTriggerId: input.botTriggerId, senderBotId: input.senderBotId }),
      threadId: str(input.threadId),
      ...(input.kbSource && { kbSource: input.kbSource }),
      ...(replyToPeer && { replyToPeer }),
      ...(input.cardId ? { cardId: input.cardId } : {}),
      cardTitle,
      target,
      ref,
      state: mode === 'context' ? 'done' : 'sent',
      autoSend: mode === 'process' && input.autoSend === true && (!input.kbSource || !!replyToPeer),
      at,
      updatedAt: at
    }
  }

  private async finishMark(entry: HandoffEntry): Promise<void> {
    try {
      await this.deps.markHandled(entry.owner, entry.handoff.cardId!)
      delete entry.markPending
      await this.store.put(entry)
    } catch (error) {
      this.deps.log(`orca mark handled ${entry.handoff.id}: ${String(error)}`)
    }
  }

  private async record(entry: HandoffEntry, line: string): Promise<OrcaHandoff> {
    const { handoff } = entry
    entry.deliveryId ??= handoffDeliveryId(handoff.id)
    if (!handoff.kbSource && handoff.autoSend && !handoff.roomId && handoff.cardId && this.deps.isIncomingCard?.(entry.owner, handoff.threadId, handoff.cardId)) {
      entry.incomingCard = true
    }
    if (!handoff.kbSource && handoff.mode === 'context' && handoff.cardId) entry.markPending = true
    await this.store.put(entry)
    if (handoff.mode === 'context') {
      if (entry.markPending) await this.finishMark(entry)
      const name = handoff.target.kind === 'bot' ? handoff.target.bot : handoff.target.agent
      line = `已作为上下文交给 ${name}：《${handoff.cardTitle}》`
    } else {
      this.startPolling()
    }
    await this.publishStatus(entry)
    if (!handoff.roomId || this.deps.me() === entry.owner) this.deps.changed(handoff)
    if (!handoff.roomId && !handoff.kbSource) await this.deps.systemLine(handoff.threadId, line)
    return entry.handoff
  }

  private async publishStatus(entry: HandoffEntry): Promise<void> {
    if (entry.handoff.kbSource) return
    try { await this.deps.publishStatus?.(entry.owner, entry.handoff, !!entry.delivered) }
    catch (error) { this.deps.log(`card status: ${String(error)}`) }
  }

  private async pass(): Promise<void> {
    const open = (await this.store.list()).filter(entry => this.open(entry) && (!entry.handoff.roomId || entry.owner === this.deps.me()))
    if (!open.length) return
    const mail = await this.inbox()
    for (const entry of open) {
      try {
        await this.advance(entry, mail)
      } catch (error) {
        this.deps.log(`orca handoff ${entry.handoff.id}: ${String(error)}`)
      }
    }
  }

  /** Consumes the identity mailbox and its Run (bot replies, worker_done, escalations);
   *  [] when both are unreadable. Replies to a handoff are addressed to the Run. */
  private async inbox(): Promise<Mail[]> {
    const rows: Rec[] = []
    try {
      const handle = await this.identity.handle()
      const checked = await this.deps.cli.run(['orchestration', 'check', '--terminal', handle, '--full'])
      rows.push(...recs(checked.messages))
    } catch (error) {
      if (error instanceof OrcaBridgeError && error.code === 'terminal_not_found') this.identity.forget()
      this.deps.log(`orca check: ${String(error)}`)
    }
    try {
      const run = await this.identity.currentRun()
      const listed = await this.deps.cli.run(['orchestration', 'inbox', '--run', run, '--limit', '100', '--full'])
      for (const item of recs(listed.messages)) {
        const id = str(item.id)
        if (id && !rows.some((row) => str(row.id) === id)) rows.push(item)
      }
    } catch (error) {
      this.deps.log(`orca inbox: ${String(error)}`)
    }
    return rows.map(toMail)
  }

  private async advance(entry: HandoffEntry, mail: Mail[]): Promise<void> {
    const before = entry.handoff
    const next: HandoffEntry = { ...entry, handoff: { ...before } }
    if (before.state !== 'done' && !(before.roomId && ['failed', 'stalled'].includes(before.state))) {
      if (before.target.kind === 'bot' || before.target.kind === 'agent') this.advanceBot(next, mail)
      else await this.advanceWorker(next, mail)
    }
    const h = next.handoff
    next.deliveryId ??= handoffDeliveryId(h.id)
    const moved = h.state !== before.state || h.result !== before.result || h.error !== before.error || h.failureKind !== before.failureKind
    if (moved) h.updatedAt = this.now()
    const roomTerminal = h.roomId && ['done', 'failed', 'stalled'].includes(h.state)
    const alreadyDelivered = !!next.delivered || next.deliveryState === 'delivered' || next.deliveryState === 'failed' || this.deliveredIds.has(h.id)
    const readyToRetry = (next.nextDeliveryAt ?? 0) <= this.now()
    const deliver = (roomTerminal || (h.state === 'done' || h.state === 'failed') && !!h.result) && !alreadyDelivered && readyToRetry && this.deps.me() === next.owner
    if (deliver) {
      try {
        await this.deps.deliver(next.owner, h, next.incomingCard, next.deliveryId)
        this.deliveredIds.add(h.id)
        next.delivered = true
        next.deliveryState = 'delivered'
        delete next.nextDeliveryAt
      } catch (error) {
        const attempts = (next.deliveryAttempts ?? 0) + 1
        next.deliveryAttempts = attempts
        this.deps.log(`orca deliver ${h.id} (attempt ${attempts}/${MAX_DELIVERY_ATTEMPTS}): ${String(error)}`)
        if (attempts >= MAX_DELIVERY_ATTEMPTS) {
          this.deliveredIds.add(h.id)
          next.delivered = true
          next.deliveryState = 'failed'
          delete next.nextDeliveryAt
          await this.deps.deliverFallbackDraft?.(next.owner, h, error instanceof Error ? error.message : String(error)).catch(
            fallbackError => this.deps.log(`orca fallback draft ${h.id}: ${String(fallbackError)}`)
          )
        } else {
          const base = this.deps.deliveryBackoffMs ?? DELIVERY_BACKOFF_BASE_MS
          next.deliveryState = 'pending'
          next.nextDeliveryAt = this.now() + base * 2 ** (attempts - 1)
        }
      }
    }
    if (JSON.stringify(next) === JSON.stringify(entry)) return
    await this.store.put(next)
    if (moved || next.delivered !== entry.delivered) await this.publishStatus(next)
    if (!moved) return
    if (!h.roomId || this.deps.me() === entry.owner) this.deps.changed(h)
    if (!h.roomId && !h.kbSource) await this.deps.systemLine(h.threadId, this.statusLine(h))
  }

  private advanceBot(entry: HandoffEntry, mail: Mail[]): void {
    const reply = mail.find((item) => item.thread === entry.handoff.ref)
    if (!reply) {
      if (entry.handoff.roomId && this.now() - entry.handoff.at >= STALL_MS) {
        entry.handoff.state = 'stalled'
        entry.handoff.error = '30 分钟内未收到 Orca 回信'
      }
      return
    }
    const kind = replyFailure(reply.body)
    if (kind !== 'other') {
      // The bot's model refused, or the API answered with an error: that is not a result.
      entry.handoff.state = 'failed'
      entry.handoff.failureKind = kind
      entry.handoff.error = reply.body
      return
    }
    if (entry.handoff.roomId && !reply.body.trim()) {
      entry.handoff.state = 'failed'
      entry.handoff.error = 'Bot 回信为空'
      return
    }
    entry.handoff.state = 'done'
    if (reply.body) entry.handoff.result = reply.body
  }

  private async advanceWorker(entry: HandoffEntry, mail: Mail[]): Promise<void> {
    const h = entry.handoff
    // A worker started on a paired server is queried there, not on this machine.
    const remote = h.target.kind === 'worker' && h.target.host?.kind === 'remote' ? h.target.host : null
    const where = remote ? ['--environment', remote.environment] : []
    const show = await this.deps.cli.run(['orchestration', 'worker-show', '--dispatch', h.ref, ...where], { remote: !!remote })
    entry.terminal = str(show.terminal) || entry.terminal
    const mine = mail.filter((item) => entry.terminal && item.from === entry.terminal)
    if (!entry.escalatedAt && mine.some((item) => item.type === 'escalation')) entry.escalatedAt = this.now()
    const done = mine.find((item) => item.type === 'worker_done' && item.body)
    if (done) entry.report = done.body
    const state = str(show.state)
    if (FAILED.has(state)) {
      h.state = 'failed'
      h.error = str(show.terminationReason) || str(show.lastFailure) || `worker ${state}`
      h.failureKind = classifyFailure(h.error)
      if (entry.report) {
        const kind = replyFailure(entry.report)
        if (kind !== 'other') {
          // A refusal submitted as the report is not a result either.
          h.failureKind = kind
          h.error = entry.report
        } else if (h.failureKind === 'other') {
          // A failed run can still have submitted its full report via worker_done; return it.
          h.result = entry.report
        }
      }
    } else if (state === 'succeeded' || str(show.stage) === 'settled') {
      // The spec puts the result in the worker_done body; the transcript's last text is the fallback.
      const text = entry.report || await this.deps.cli
        .run(['orchestration', 'worker-read', '--dispatch', h.ref, ...where], { remote: !!remote })
        .then(transcriptResult, () => '')
      const kind = replyFailure(text)
      if (kind !== 'other') {
        // A run that settled on the model's own error did not do the work.
        h.state = 'failed'
        h.failureKind = kind
        h.error = text
      } else if (text) {
        h.state = 'done'
        h.result = text
      } else {
        h.state = 'done'
      }
    } else if (entry.escalatedAt && this.now() - h.at > STALL_MS) {
      h.state = 'stalled'
    } else if (state && h.state === 'sent') {
      h.state = 'working'
    }
  }

  private statusLine(h: OrcaHandoff): string {
    const who =
      h.target.kind === 'bot'
        ? `bot ${h.target.bot}`
        : h.target.kind === 'agent'
          ? `${h.target.agent}（${h.target.workspaceName}）`
          : `${h.target.agent} worker（${h.target.workspaceName}）`
    switch (h.state) {
      case 'working':
        return `${who} 已开始处理「${h.cardTitle}」`
      case 'done':
        return h.result ? `${who} 已完成「${h.cardTitle}」` : `${who} 已完成「${h.cardTitle}」，但没有返回结果正文`
      case 'failed': {
        const label = failureLabel(h.failureKind)
        return label
          ? `${who} 处理「${h.cardTitle}」失败：${label}`
          : `${who} 处理「${h.cardTitle}」失败：${h.error ?? '未知原因'}`
      }
      case 'stalled':
        return `${who} 处理「${h.cardTitle}」超过 30 分钟未回报，Orca 信箱里有异常提醒，请到 Orca 查看`
      default:
        return `「${h.cardTitle}」已送达 ${who}`
    }
  }
}
