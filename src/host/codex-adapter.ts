// Codex host adapter for Podpost v0.5.0:
// - Cross-platform Codex CLI binary discovery (PATH, nvm, fnm, volta, Homebrew, Windows .exe/.cmd)
// - Read-only workspace & session discovery from CODEX_HOME (state_*.sqlite, session_index.jsonl, sessions/*.jsonl, config.toml)
// - Card handoff to existing Codex sessions (`codex queue` with `codex exec resume` fallback)
// - Card handoff to new Codex sessions (`codex exec` background with MCP auto-reply fallback, or interactive launch)
// - Group `@Bot` auto-trigger execution via `codex exec`
//
// Security invariant: every child process uses argv arrays with `shell: false`, strict session/path
// validation, equals-form flags for arbitrary text (`--message=...`), and `--` before positional args.

import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, posix, win32 } from 'node:path'

const loadBuiltin = createRequire(import.meta.url)

export const CODEX_HANDOFF_LIMIT = 8000
const DEFAULT_PROBE_TIMEOUT_MS = 5_000
const DEFAULT_QUEUE_TIMEOUT_MS = 20_000
const DEFAULT_EXEC_TIMEOUT_MS = 10 * 60_000

export type CodexCliSource =
  | 'setting'
  | 'env'
  | 'path'
  | 'nvm'
  | 'fnm'
  | 'volta'
  | 'homebrew'
  | 'common'

export type CodexCliCandidate = {
  bin: string
  source: CodexCliSource
}

export type CodexCliInfo = {
  found: boolean
  bin?: string
  source?: CodexCliSource
  version?: string
  reason?: string
}

export type CodexSessionTarget = {
  id: string
  cwd: string
  branch?: string
  title: string
  updatedAt: number
  createdAt?: number
  model?: string
  source?: string
  rolloutPath?: string
}

export type CodexWorkspaceTarget = {
  cwd: string
  name: string
  branch?: string
  updatedAt: number
  sessionCount: number
  sessions: CodexSessionTarget[]
}

export type CodexDiscoveryResult = {
  available: boolean
  cli: CodexCliInfo
  codexHome: string
  workspaces: CodexWorkspaceTarget[]
  sessions: CodexSessionTarget[]
}

export type CodexCardPayload = {
  id?: string
  roomId?: string
  title: string
  content: string
  tags?: string[]
  from?: string
  attachments?: string[]
}

export type CodexFallbackReplyPayload = {
  cardId?: string
  roomId?: string
  title: string
  content: string
  tags: string[]
  markHandled: boolean
}

export type CodexHandoffMode = 'existing' | 'new-exec' | 'new-interactive'
export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export type CodexInteractiveLaunchSpec = {
  bin: string
  args: string[]
  cwd: string
  env: Record<string, string | undefined>
}

export type CodexHandoffRequest = {
  card: CodexCardPayload
  mode?: CodexHandoffMode
  sessionId?: string
  cwd?: string
  note?: string
  autoReply?: boolean
  contextOnly?: boolean
  model?: string
  sandbox?: CodexSandboxMode
  profile?: string
  skipGitRepoCheck?: boolean
  resumeAfterQueue?: boolean
  fallbackToExecResume?: boolean
  timeoutMs?: number
  detectMcpReply?: (cardId: string) => Promise<boolean>
  sendFallbackReply?: (payload: CodexFallbackReplyPayload) => Promise<void>
  launchInteractive?: (spec: CodexInteractiveLaunchSpec) => Promise<{ pid?: number; launched: boolean }>
}

export type CodexHandoffResult = {
  ok: boolean
  method: 'queue' | 'exec-resume' | 'exec' | 'interactive'
  sessionId?: string
  cwd?: string
  delivered: boolean
  finalMessage?: string
  mcpReplied?: boolean
  fallbackReplied?: boolean
  pid?: number
  argv?: string[]
  warnings?: string[]
}

export type CodexBotRoomMessage = {
  id: string
  from: string
  senderBotId?: string
  at: number
  text?: string
  card?: {
    title: string
    content: string
    tags?: string[]
  }
}

export type CodexBotTriggerRequest = {
  triggerId?: string
  roomId: string
  roomName: string
  botName: string
  cwd: string
  message: CodexBotRoomMessage
  history?: CodexBotRoomMessage[]
  attachments?: string[]
  members?: string[]
  model?: string
  sandbox?: CodexSandboxMode
  profile?: string
  skipGitRepoCheck?: boolean
  timeoutMs?: number
  sendRoomReply?: (payload: {
    roomId: string
    replyToMessageId: string
    triggerId?: string
    botName: string
    text: string
  }) => Promise<void>
}

export type CodexBotTriggerResult = {
  ok: boolean
  roomId: string
  replyToMessageId: string
  triggerId?: string
  sessionId?: string
  replyText: string
  replied: boolean
}

export type SpawnCommandInput = {
  bin: string
  args: string[]
  cwd?: string
  stdin?: string
  env?: Record<string, string | undefined>
  timeoutMs: number
}

export type SpawnCommandOutput = {
  stdout: string
  stderr: string
  code: number | null
  timedOut: boolean
}

export type SpawnRunner = (input: SpawnCommandInput) => Promise<SpawnCommandOutput>

export type CodexAdapterOptions = {
  codexBin?: string
  codexHome?: string
  home?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  runner?: SpawnRunner
  isExecutable?: (filePath: string) => boolean
  readDir?: (dirPath: string) => string[]
  launchInteractive?: (spec: CodexInteractiveLaunchSpec) => Promise<{ pid?: number; launched: boolean }>
}

export class CodexAdapterError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
    this.name = 'CodexAdapterError'
  }
}

// ── Validation & Safe Argument Builders ──────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/
const SAFE_OPTION_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/
const SANDBOX_MODES = new Set<CodexSandboxMode>(['read-only', 'workspace-write', 'danger-full-access'])

export function assertSafeSessionId(raw: string): string {
  if (typeof raw !== 'string') {
    throw new CodexAdapterError('invalid_session_id', 'Session ID must be a string')
  }
  const value = raw.trim()
  if (!value || value.length > 128) {
    throw new CodexAdapterError('invalid_session_id', 'Session ID is empty or too long')
  }
  if (value.startsWith('-')) {
    throw new CodexAdapterError('invalid_session_id', 'Session ID must not start with "-"')
  }
  if (/[\0\r\n\t\s]/.test(value) || value.includes('..')) {
    throw new CodexAdapterError('invalid_session_id', 'Session ID contains disallowed characters')
  }
  if (!UUID_RE.test(value) && !SAFE_SESSION_ID_RE.test(value)) {
    throw new CodexAdapterError('invalid_session_id', 'Session ID contains invalid characters')
  }
  return value
}

function isAbsoluteForPlatform(value: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/?*]+\\[^\\/?*]+/.test(value)
  }
  return value.startsWith('/')
}

export function assertSafePath(raw: string, platform: NodeJS.Platform = process.platform): string {
  if (typeof raw !== 'string') {
    throw new CodexAdapterError('invalid_path', 'Path must be a string')
  }
  const value = raw.trim()
  if (!value || /[\0\r\n]/.test(value)) {
    throw new CodexAdapterError('invalid_path', 'Path contains invalid control characters')
  }
  if (value.startsWith('-')) {
    throw new CodexAdapterError('invalid_path', 'Path must not start with "-"')
  }
  if (!isAbsoluteForPlatform(value, platform)) {
    throw new CodexAdapterError('invalid_path', `Path must be absolute: ${value}`)
  }
  return value
}

export function assertSafeOptionValue(label: string, raw: string): string {
  if (typeof raw !== 'string') {
    throw new CodexAdapterError('invalid_argument', `${label} must be a string`)
  }
  const value = raw.trim()
  if (!value || value.startsWith('-') || !SAFE_OPTION_VALUE_RE.test(value)) {
    throw new CodexAdapterError('invalid_argument', `Invalid ${label}: ${raw}`)
  }
  return value
}

function assertSafeSandbox(sandbox?: CodexSandboxMode): CodexSandboxMode | undefined {
  if (sandbox === undefined) return undefined
  if (!SANDBOX_MODES.has(sandbox)) {
    throw new CodexAdapterError('invalid_argument', `Invalid sandbox mode: ${String(sandbox)}`)
  }
  return sandbox
}

export function buildQueueArgs(options: {
  sessionId: string
  message: string
  cwd?: string
  resumeAfterQueue?: boolean
  profile?: string
  platform?: NodeJS.Platform
}): string[] {
  const sessionId = assertSafeSessionId(options.sessionId)
  if (typeof options.message !== 'string' || !options.message.trim() || options.message.includes('\0')) {
    throw new CodexAdapterError('invalid_argument', 'Queue message must be a non-empty string without NUL bytes')
  }
  const args = ['queue', `--thread=${sessionId}`, `--message=${options.message}`]
  if (options.resumeAfterQueue !== false) {
    args.push('--resume')
  }
  if (options.cwd) {
    args.push('-C', assertSafePath(options.cwd, options.platform))
  }
  if (options.profile) {
    args.push('-p', assertSafeOptionValue('profile', options.profile))
  }
  return args
}

export function buildExecArgs(options: {
  cwd: string
  outputFile: string
  model?: string
  sandbox?: CodexSandboxMode
  profile?: string
  skipGitRepoCheck?: boolean
  platform?: NodeJS.Platform
}): string[] {
  const cwd = assertSafePath(options.cwd, options.platform)
  const outputFile = assertSafePath(options.outputFile, options.platform)
  const args = ['exec', '--json', '-o', outputFile, '-C', cwd]
  if (options.model) args.push('-m', assertSafeOptionValue('model', options.model))
  const sandbox = assertSafeSandbox(options.sandbox)
  if (sandbox) args.push('-s', sandbox)
  if (options.profile) args.push('-p', assertSafeOptionValue('profile', options.profile))
  if (options.skipGitRepoCheck !== false) args.push('--skip-git-repo-check')
  // `-` reads the prompt cleanly from stdin so arbitrary card content is never parsed as CLI flags.
  args.push('-')
  return args
}

export function buildExecResumeArgs(options: {
  sessionId: string
  outputFile: string
  model?: string
  skipGitRepoCheck?: boolean
  platform?: NodeJS.Platform
}): string[] {
  const sessionId = assertSafeSessionId(options.sessionId)
  const outputFile = assertSafePath(options.outputFile, options.platform)
  const args = ['exec', 'resume', '--json', '-o', outputFile]
  if (options.model) args.push('-m', assertSafeOptionValue('model', options.model))
  if (options.skipGitRepoCheck !== false) args.push('--skip-git-repo-check')
  args.push('--', sessionId, '-')
  return args
}

export function buildInteractiveArgs(options: {
  cwd: string
  prompt?: string
  model?: string
  profile?: string
  platform?: NodeJS.Platform
}): string[] {
  const cwd = assertSafePath(options.cwd, options.platform)
  const args = ['-C', cwd]
  if (options.model) args.push('-m', assertSafeOptionValue('model', options.model))
  if (options.profile) args.push('-p', assertSafeOptionValue('profile', options.profile))
  if (options.prompt && options.prompt.trim()) {
    if (options.prompt.includes('\0')) {
      throw new CodexAdapterError('invalid_argument', 'Interactive prompt must not contain NUL bytes')
    }
    args.push('--', options.prompt)
  }
  return args
}

// ── Binary & Environment Discovery ───────────────────────────────────────────

function defaultIsExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath, { throwIfNoEntry: false })
    if (!st || !st.isFile()) return false
    if (platform === 'win32') return true
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function defaultReadDir(dirPath: string): string[] {
  try {
    return readdirSync(dirPath)
  } catch {
    return []
  }
}

function envValue(env: Record<string, string | undefined>, key: string, platform: NodeJS.Platform): string | undefined {
  if (env[key]) return env[key]
  if (platform !== 'win32') return undefined
  const upper = key.toUpperCase()
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() === upper && value) return value
  }
  return undefined
}

function splitPathEnv(env: Record<string, string | undefined>, platform: NodeJS.Platform): string[] {
  const delimiter = platform === 'win32' ? win32.delimiter : posix.delimiter
  const values: string[] = []
  if (platform === 'win32') {
    for (const [name, value] of Object.entries(env)) {
      if (name.toUpperCase() === 'PATH' && value) values.push(value)
    }
  } else if (env.PATH) {
    values.push(env.PATH)
  }
  const dirs: string[] = []
  for (const raw of values) {
    for (const piece of raw.split(delimiter)) {
      const cleaned = piece.trim().replace(/^"(.*)"$/, '$1')
      if (cleaned) dirs.push(cleaned)
    }
  }
  return dirs
}

function sortVersionsDesc(entries: string[]): string[] {
  return entries
    .filter((name) => /^v?\d+\.\d+\.\d+/.test(name))
    .sort((a, b) => b.replace(/^v/, '').localeCompare(a.replace(/^v/, ''), 'en', { numeric: true }))
}

export function resolveCodexHome(options: {
  codexHome?: string
  home?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
} = {}): string {
  const platform = options.platform ?? process.platform
  const pathMod = platform === 'win32' ? win32 : posix
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const explicit = options.codexHome?.trim() || envValue(env, 'CODEX_HOME', platform)?.trim()
  if (explicit) return explicit
  return pathMod.join(home, '.codex')
}

export function codexCandidates(options: {
  codexBin?: string
  home?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  readDir?: (dirPath: string) => string[]
} = {}): CodexCliCandidate[] {
  const platform = options.platform ?? process.platform
  const pathMod = platform === 'win32' ? win32 : posix
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const readDir = options.readDir ?? defaultReadDir
  const list: CodexCliCandidate[] = []
  const seen = new Set<string>()

  const add = (candidate: string | undefined, source: CodexCliSource) => {
    const value = candidate?.trim().replace(/^"(.*)"$/, '$1')
    if (!value) return
    const key = platform === 'win32' ? value.toLowerCase() : value
    if (seen.has(key)) return
    seen.add(key)
    list.push({ bin: value, source })
  }

  add(options.codexBin, 'setting')
  add(envValue(env, 'PODPOST_CODEX_BIN', platform), 'env')
  add(envValue(env, 'CODEX_CLI_PATH', platform), 'env')

  const names = platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex']

  for (const dir of splitPathEnv(env, platform)) {
    if (!isAbsoluteForPlatform(dir, platform)) continue
    for (const name of names) add(pathMod.join(dir, name), 'path')
  }

  if (platform === 'win32') {
    const appData = envValue(env, 'APPDATA', platform) || pathMod.join(home, 'AppData', 'Roaming')
    const localAppData = envValue(env, 'LOCALAPPDATA', platform) || pathMod.join(home, 'AppData', 'Local')
    const nvmSymlink = envValue(env, 'NVM_SYMLINK', platform)
    const voltaHome = envValue(env, 'VOLTA_HOME', platform) || pathMod.join(localAppData, 'Volta')
    const fnmDir = envValue(env, 'FNM_DIR', platform) || pathMod.join(appData, 'fnm')
    const nvmHome = envValue(env, 'NVM_HOME', platform) || pathMod.join(appData, 'nvm')

    for (const name of names) {
      add(pathMod.join(appData, 'npm', name), 'common')
      if (nvmSymlink) add(pathMod.join(nvmSymlink, name), 'nvm')
      add(pathMod.join(voltaHome, 'bin', name), 'volta')
      add(pathMod.join(localAppData, 'Programs', 'Codex', name), 'common')
    }
    for (const version of sortVersionsDesc(readDir(nvmHome))) {
      for (const name of names) add(pathMod.join(nvmHome, version, name), 'nvm')
    }
    const fnmVersions = pathMod.join(fnmDir, 'node-versions')
    for (const version of sortVersionsDesc(readDir(fnmVersions))) {
      for (const name of names) add(pathMod.join(fnmVersions, version, 'installation', name), 'fnm')
    }
    return list
  }

  // POSIX (macOS / Linux): nvm, fnm, volta, Homebrew, npm-global, local bins
  const nvmDir = envValue(env, 'NVM_DIR', platform) || pathMod.join(home, '.nvm')
  const nvmNodeDir = pathMod.join(nvmDir, 'versions', 'node')
  for (const version of sortVersionsDesc(readDir(nvmNodeDir))) {
    add(pathMod.join(nvmNodeDir, version, 'bin', 'codex'), 'nvm')
  }

  const fnmRoots = [
    envValue(env, 'FNM_DIR', platform),
    pathMod.join(home, '.fnm'),
    pathMod.join(home, '.local', 'share', 'fnm'),
    pathMod.join(home, 'Library', 'Application Support', 'fnm')
  ].filter((v): v is string => Boolean(v))
  for (const root of fnmRoots) {
    const versionsDir = pathMod.join(root, 'node-versions')
    for (const version of sortVersionsDesc(readDir(versionsDir))) {
      add(pathMod.join(versionsDir, version, 'installation', 'bin', 'codex'), 'fnm')
    }
  }

  const voltaHome = envValue(env, 'VOLTA_HOME', platform) || pathMod.join(home, '.volta')
  add(pathMod.join(voltaHome, 'bin', 'codex'), 'volta')

  add('/opt/homebrew/bin/codex', 'homebrew')
  add('/usr/local/bin/codex', 'homebrew')
  add(pathMod.join(home, '.local', 'bin', 'codex'), 'common')
  add(pathMod.join(home, '.npm-global', 'bin', 'codex'), 'common')
  add(pathMod.join(home, '.cargo', 'bin', 'codex'), 'common')
  add('/usr/bin/codex', 'common')

  return list
}

/**
 * Resolves a Windows npm `.cmd` shim (e.g. `%APPDATA%\npm\codex.cmd`) to direct
 * `[node.exe, codex.js]` invocation so we NEVER need `shell: true`.
 */
export function resolveWindowsCmdTarget(
  cmdPath: string,
  options: { exists?: (p: string) => boolean; readText?: (p: string) => string } = {}
): { bin: string; prefixArgs: string[] } | null {
  if (!/\.cmd$/i.test(cmdPath)) return null
  const exists = options.exists ?? existsSync
  const readText = options.readText ?? ((p: string) => readFileSync(p, 'utf8'))
  const dir = win32.dirname(cmdPath)
  const siblingScript = win32.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
  let scriptPath: string | null = exists(siblingScript) ? siblingScript : null
  if (!scriptPath) {
    try {
      const content = readText(cmdPath)
      const match = /"%~dp0\\([^"\r\n]+\.(?:js|mjs|cjs))"/i.exec(content) ||
        /"%dp0%\\([^"\r\n]+\.(?:js|mjs|cjs))"/i.exec(content)
      if (match) {
        const candidate = win32.join(dir, match[1])
        if (exists(candidate)) scriptPath = candidate
      }
    } catch {
      return null
    }
  }
  if (!scriptPath) return null
  const siblingNode = win32.join(dir, 'node.exe')
  const nodeBin = exists(siblingNode) ? siblingNode : process.execPath
  return { bin: nodeBin, prefixArgs: [scriptPath] }
}

export function createProcessRunner(platform: NodeJS.Platform = process.platform): SpawnRunner {
  return ({ bin, args, cwd, stdin, env, timeoutMs }) =>
    new Promise((resolve, reject) => {
      let execBin = bin
      let execArgs = args
      if (platform === 'win32' && /\.cmd$/i.test(bin)) {
        const resolved = resolveWindowsCmdTarget(bin)
        if (!resolved) {
          reject(new CodexAdapterError('codex_cli_missing', `Cannot safely invoke Windows .cmd shim without shell: ${bin}`))
          return
        }
        execBin = resolved.bin
        execArgs = [...resolved.prefixArgs, ...args]
      }

      const child = spawn(execBin, execArgs, {
        cwd,
        env: env ?? process.env,
        stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true
      })

      let stdout = ''
      let stderr = ''
      let timedOut = false
      let settled = false

      const finish = (code: number | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ stdout, stderr, code, timedOut })
      }

      const timer = setTimeout(() => {
        timedOut = true
        try {
          child.kill('SIGKILL')
        } catch {
          // Process already exited.
        }
      }, timeoutMs)

      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => { stdout += chunk })
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => { stderr += chunk })

      child.on('error', (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      })
      child.on('close', (code) => finish(code))

      if (stdin !== undefined && child.stdin) {
        child.stdin.end(stdin, 'utf8')
      }
    })
}

export function parseCodexVersion(output: string): string | undefined {
  const match = /\bcodex(?:-cli)?\s+v?(\d+\.\d+\.\d+(?:[-+][^\s]+)?)\b/i.exec(output)
  if (match) return match[1]
  const fallback = /\bv?(\d+\.\d+\.\d+(?:[-+][^\s]+)?)\b/.exec(output)
  return fallback?.[1]
}

// ── Session & Workspace Discovery (Read-Only) ────────────────────────────────

function normalizeTimestampMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? Math.trunc(value) : Math.trunc(value * 1000)
  }
  if (typeof value === 'string' && value.trim()) {
    const asNumber = Number(value)
    if (Number.isFinite(asNumber) && asNumber > 0) {
      return asNumber > 1e12 ? Math.trunc(asNumber) : Math.trunc(asNumber * 1000)
    }
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return 0
}

function cleanTitle(raw: unknown, fallback = 'Untitled session'): string {
  if (typeof raw !== 'string') return fallback
  const singleLine = raw.replace(/\s+/g, ' ').trim()
  if (!singleLine) return fallback
  return singleLine.length > 120 ? singleLine.slice(0, 117) + '...' : singleLine
}

function findLatestStateSqlite(codexHome: string): string | null {
  try {
    const files = readdirSync(codexHome)
      .map((name) => {
        const match = /^state(?:_(\d+))?\.sqlite$/i.exec(name)
        return match ? { name, version: match[1] ? Number(match[1]) : 0 } : null
      })
      .filter((item): item is { name: string; version: number } => item !== null)
      .sort((a, b) => b.version - a.version)
    if (!files.length) return null
    return join(codexHome, files[0].name)
  } catch {
    return null
  }
}

type SqliteStateSnapshot = {
  sessions: CodexSessionTarget[]
  projectRoots: string[]
}

function readStateSqlite(dbPath: string): SqliteStateSnapshot {
  const result: SqliteStateSnapshot = { sessions: [], projectRoots: [] }
  if (!existsSync(dbPath)) return result

  // Primary path: Node built-in `node:sqlite` (Node 22.5+ / Node 24+).
  try {
    const sqlite = loadBuiltin('node:sqlite') as {
      DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => {
        prepare(sql: string): { all(): Record<string, unknown>[] }
        close(): void
      }
    }
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
    try {
      const tableNames = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name || ''))
      )
      if (tableNames.has('threads')) {
        const columns = new Set(
          db.prepare('PRAGMA table_info(threads)').all().map((row) => String(row.name || ''))
        )
        const selectCols = [
          'id', 'cwd', 'title', 'git_branch', 'created_at', 'updated_at', 'source', 'rollout_path', 'archived',
          ...(columns.has('name') ? ['name'] : []),
          ...(columns.has('preview') ? ['preview'] : []),
          ...(columns.has('first_user_message') ? ['first_user_message'] : []),
          ...(columns.has('created_at_ms') ? ['created_at_ms'] : []),
          ...(columns.has('updated_at_ms') ? ['updated_at_ms'] : []),
          ...(columns.has('recency_at_ms') ? ['recency_at_ms'] : []),
          ...(columns.has('model') ? ['model'] : []),
          ...(columns.has('thread_source') ? ['thread_source'] : [])
        ]
        const whereClause = columns.has('archived') ? 'WHERE archived = 0' : ''
        const orderCol = columns.has('updated_at_ms') ? 'COALESCE(updated_at_ms, updated_at * 1000)' : 'updated_at'
        const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM threads ${whereClause} ORDER BY ${orderCol} DESC LIMIT 500`).all()
        for (const row of rows) {
          const id = typeof row.id === 'string' ? row.id.trim() : ''
          const cwd = typeof row.cwd === 'string' ? row.cwd.trim() : ''
          if (!id || !cwd) continue
          const title = cleanTitle(row.name || row.title || row.preview || row.first_user_message)
          const updatedAt = normalizeTimestampMs(row.updated_at_ms ?? row.recency_at_ms ?? row.updated_at)
          const createdAt = normalizeTimestampMs(row.created_at_ms ?? row.created_at) || undefined
          result.sessions.push({
            id,
            cwd,
            ...(typeof row.git_branch === 'string' && row.git_branch.trim() ? { branch: row.git_branch.trim() } : {}),
            title,
            updatedAt,
            ...(createdAt ? { createdAt } : {}),
            ...(typeof row.model === 'string' && row.model.trim() ? { model: row.model.trim() } : {}),
            ...(typeof (row.thread_source || row.source) === 'string' ? { source: String(row.thread_source || row.source) } : {}),
            ...(typeof row.rollout_path === 'string' && row.rollout_path.trim() ? { rolloutPath: row.rollout_path.trim() } : {})
          })
        }
      }
      if (tableNames.has('project_roots')) {
        const roots = db.prepare('SELECT path FROM project_roots ORDER BY position ASC').all()
        for (const row of roots) {
          if (typeof row.path === 'string' && row.path.trim()) result.projectRoots.push(row.path.trim())
        }
      }
      return result
    } finally {
      db.close()
    }
  } catch {
    // Fall back to `sqlite3` CLI if `node:sqlite` is unavailable on older Node runtimes.
  }

  try {
    const query = 'SELECT id, cwd, title, git_branch, created_at, updated_at, source, rollout_path FROM threads WHERE archived = 0 ORDER BY updated_at DESC LIMIT 500;'
    const proc = spawnSync('sqlite3', ['-readonly', '-json', dbPath, query], {
      encoding: 'utf8',
      timeout: 3000,
      shell: false,
      windowsHide: true
    })
    if (proc.status === 0 && proc.stdout.trim()) {
      const rows = JSON.parse(proc.stdout) as Record<string, unknown>[]
      if (Array.isArray(rows)) {
        for (const row of rows) {
          const id = typeof row.id === 'string' ? row.id.trim() : ''
          const cwd = typeof row.cwd === 'string' ? row.cwd.trim() : ''
          if (!id || !cwd) continue
          result.sessions.push({
            id,
            cwd,
            ...(typeof row.git_branch === 'string' && row.git_branch.trim() ? { branch: row.git_branch.trim() } : {}),
            title: cleanTitle(row.title),
            updatedAt: normalizeTimestampMs(row.updated_at),
            ...(normalizeTimestampMs(row.created_at) ? { createdAt: normalizeTimestampMs(row.created_at) } : {}),
            ...(typeof row.source === 'string' && row.source.trim() ? { source: row.source.trim() } : {}),
            ...(typeof row.rollout_path === 'string' && row.rollout_path.trim() ? { rolloutPath: row.rollout_path.trim() } : {})
          })
        }
      }
    }
  } catch {
    // Ignore sqlite3 CLI fallback errors; rollout JSONL discovery still runs.
  }

  return result
}

function readSessionIndex(codexHome: string): Map<string, { title?: string; updatedAt: number }> {
  const map = new Map<string, { title?: string; updatedAt: number }>()
  const indexPath = join(codexHome, 'session_index.jsonl')
  let text = ''
  try {
    text = readFileSync(indexPath, 'utf8')
  } catch {
    return map
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    try {
      const entry = JSON.parse(line) as Record<string, unknown>
      const id = typeof entry.id === 'string' ? entry.id.trim() : ''
      if (!id) continue
      const title = typeof entry.thread_name === 'string' && entry.thread_name.trim()
        ? cleanTitle(entry.thread_name)
        : undefined
      const updatedAt = normalizeTimestampMs(entry.updated_at)
      const prev = map.get(id)
      if (!prev || updatedAt >= prev.updatedAt) {
        map.set(id, { title: title || prev?.title, updatedAt: Math.max(updatedAt, prev?.updatedAt ?? 0) })
      }
    } catch {
      // Skip malformed line.
    }
  }
  return map
}

function collectRolloutJsonlFiles(dirPath: string, depth = 0, out: string[] = []): string[] {
  if (depth > 5 || out.length >= 250) return out
  let entries
  try {
    entries = readdirSync(dirPath, { withFileTypes: true })
  } catch {
    return out
  }
  // Traverse newest directories/files first (YYYY/MM/DD ordering).
  entries.sort((a, b) => b.name.localeCompare(a.name))
  for (const entry of entries) {
    if (out.length >= 250) break
    const full = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      collectRolloutJsonlFiles(full, depth + 1, out)
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full)
    }
  }
  return out
}

function parseRolloutJsonlFile(filePath: string): CodexSessionTarget | null {
  let content = ''
  try {
    content = readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
  const lines = content.split(/\r?\n/, 40)
  let id = ''
  let cwd = ''
  let branch: string | undefined
  let source: string | undefined
  let createdAt = 0
  let title = ''

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    let record: Record<string, unknown>
    try {
      record = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const payload = record.payload && typeof record.payload === 'object' ? (record.payload as Record<string, unknown>) : null
    if (record.type === 'session_meta' && payload) {
      id = String(payload.id || payload.session_id || '').trim()
      cwd = String(payload.cwd || '').trim()
      const git = payload.git && typeof payload.git === 'object' ? (payload.git as Record<string, unknown>) : null
      if (git && typeof git.branch === 'string' && git.branch.trim()) {
        branch = git.branch.trim()
      }
      if (typeof (payload.thread_source || payload.source) === 'string') {
        source = String(payload.thread_source || payload.source)
      }
      createdAt = normalizeTimestampMs(payload.timestamp ?? record.timestamp)
    } else if (!title && payload) {
      if (record.type === 'event_msg' && payload.type === 'user_message' && typeof payload.message === 'string') {
        title = cleanTitle(payload.message)
      } else if (record.type === 'response_item' && payload.role === 'user' && Array.isArray(payload.content)) {
        const textPart = payload.content.find((p): p is Record<string, unknown> =>
          Boolean(p && typeof p === 'object' && typeof (p as Record<string, unknown>).text === 'string')
        )
        if (textPart) title = cleanTitle(textPart.text)
      }
    }
    if (id && cwd && title) break
  }

  if (!id || !cwd) return null
  let mtimeMs = createdAt
  try {
    mtimeMs = Math.max(mtimeMs, Math.trunc(statSync(filePath).mtimeMs))
  } catch {
    // Ignore stat errors.
  }
  return {
    id,
    cwd,
    ...(branch ? { branch } : {}),
    title: title || cleanTitle(basename(cwd)),
    updatedAt: mtimeMs,
    ...(createdAt ? { createdAt } : {}),
    ...(source ? { source } : {}),
    rolloutPath: filePath
  }
}

function readTrustedProjectsFromConfigToml(codexHome: string): string[] {
  const projects: string[] = []
  let text = ''
  try {
    text = readFileSync(join(codexHome, 'config.toml'), 'utf8')
  } catch {
    return projects
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    const quoted = /^\[projects\."([^"]+)"\]$/.exec(line)
    if (quoted) {
      try {
        projects.push(JSON.parse(`"${quoted[1]}"`))
      } catch {
        projects.push(quoted[1])
      }
      continue
    }
    const singleQuoted = /^\[projects\.'([^']+)'\]$/.exec(line)
    if (singleQuoted) {
      projects.push(singleQuoted[1])
    }
  }
  return projects
}

export function readCodexSessionsAndWorkspaces(codexHome: string, platform: NodeJS.Platform = process.platform): {
  sessions: CodexSessionTarget[]
  workspaces: CodexWorkspaceTarget[]
} {
  const sessionMap = new Map<string, CodexSessionTarget>()
  const workspaceSet = new Set<string>()
  const indexMap = readSessionIndex(codexHome)

  // 1. Primary source: state_<N>.sqlite
  const dbPath = findLatestStateSqlite(codexHome)
  if (dbPath) {
    const snapshot = readStateSqlite(dbPath)
    for (const root of snapshot.projectRoots) workspaceSet.add(root)
    for (const session of snapshot.sessions) {
      sessionMap.set(session.id, session)
      workspaceSet.add(session.cwd)
    }
  }

  // 2. Fallback / supplement: plain JSONL rollouts under sessions/
  const rolloutFiles = collectRolloutJsonlFiles(join(codexHome, 'sessions'))
  for (const file of rolloutFiles) {
    const parsed = parseRolloutJsonlFile(file)
    if (!parsed) continue
    workspaceSet.add(parsed.cwd)
    const existing = sessionMap.get(parsed.id)
    if (!existing) {
      sessionMap.set(parsed.id, parsed)
    } else {
      sessionMap.set(parsed.id, {
        ...existing,
        branch: existing.branch || parsed.branch,
        updatedAt: Math.max(existing.updatedAt, parsed.updatedAt),
        rolloutPath: existing.rolloutPath || parsed.rolloutPath
      })
    }
  }

  // 3. Merge user-renamed titles and timestamps from session_index.jsonl
  for (const [id, meta] of indexMap.entries()) {
    const existing = sessionMap.get(id)
    if (!existing) continue
    sessionMap.set(id, {
      ...existing,
      title: meta.title || existing.title,
      updatedAt: Math.max(existing.updatedAt, meta.updatedAt)
    })
  }

  // 4. Include trusted projects from config.toml even before a session exists
  for (const dir of readTrustedProjectsFromConfigToml(codexHome)) {
    if (isAbsoluteForPlatform(dir, platform)) workspaceSet.add(dir)
  }

  const sessions = [...sessionMap.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  const grouped = new Map<string, CodexSessionTarget[]>()
  for (const cwd of workspaceSet) grouped.set(cwd, [])
  for (const session of sessions) {
    const bucket = grouped.get(session.cwd)
    if (bucket) bucket.push(session)
    else grouped.set(session.cwd, [session])
  }

  const pathMod = platform === 'win32' ? win32 : posix
  const workspaces: CodexWorkspaceTarget[] = [...grouped.entries()]
    .map(([cwd, wsSessions]) => {
      const sorted = [...wsSessions].sort((a, b) => b.updatedAt - a.updatedAt)
      const latest = sorted[0]
      return {
        cwd,
        name: pathMod.basename(cwd) || cwd,
        ...(latest?.branch ? { branch: latest.branch } : {}),
        updatedAt: latest?.updatedAt ?? 0,
        sessionCount: sorted.length,
        sessions: sorted
      }
    })
    .sort((a, b) => b.updatedAt - a.updatedAt || a.cwd.localeCompare(b.cwd))

  return { sessions, workspaces }
}

// ── Prompt Formatting & Output Parsing ───────────────────────────────────────

function clipText(text: string, limit = CODEX_HANDOFF_LIMIT): string {
  if (text.length <= limit) return text
  const suffix = '\n\n…(truncated)'
  return text.slice(0, Math.max(0, limit - suffix.length)) + suffix
}

export function formatCardPrompt(
  card: CodexCardPayload,
  options: { autoReply?: boolean; contextOnly?: boolean; note?: string } = {}
): string {
  const lines: string[] = []
  if (options.contextOnly) {
    lines.push(`[Podpost Context] Reference card "${card.title}" (informational only; no Podpost reply required).`)
  } else {
    lines.push(`[Podpost Card] Please handle the following team context card:`)
  }
  if (card.id) lines.push(`- Card ID: ${card.id}`)
  if (card.roomId) lines.push(`- Room ID: ${card.roomId}`)
  if (card.from) lines.push(`- From: ${card.from}`)
  lines.push(`- Title: ${card.title.trim()}`)
  if (card.tags?.length) lines.push(`- Tags: ${card.tags.join(', ')}`)
  if (card.attachments?.length) lines.push(`- Attachments: ${card.attachments.join('; ')}`)
  if (options.note?.trim()) lines.push(`- Note: ${options.note.trim()}`)
  lines.push('')
  lines.push(card.content.trim())

  if (!options.contextOnly && options.autoReply) {
    lines.push('')
    if (card.id) {
      const roomArg = card.roomId ? `, room_id: "${card.roomId}"` : ''
      lines.push(
        `[Auto-Reply Instruction] When finished, call the Podpost MCP tool \`podpost_reply\` with { id: "${card.id}"${roomArg}, text: "<concise structured summary>" } to send a Re: result card and mark the original card handled. Also output the same concise summary as your final assistant message.`
      )
    } else {
      lines.push(
        '[Auto-Reply Instruction] When finished, provide a concise structured summary as your final assistant message so Podpost can send the Re: result card automatically.'
      )
    }
  }

  return clipText(lines.join('\n'))
}

function formatBotMessageBody(message: CodexBotRoomMessage): string {
  if (message.card) {
    return [message.card.title, message.card.content, ...(message.card.tags ?? [])].filter(Boolean).join('\n')
  }
  return message.text ?? ''
}

export function formatBotTriggerPrompt(req: CodexBotTriggerRequest): string {
  const header = [
    `You are room member @${req.botName} in Podpost room "${req.roomName}" (roomId: ${req.roomId}).`,
    'Answer the request concisely and accurately based on the workspace and room context.',
    'Do NOT @-mention other Bots in your reply. Your final assistant message will be posted back to the room automatically.',
    '',
    `Triggered by: ${req.message.from}`,
    formatBotMessageBody(req.message)
  ]
  if (req.attachments?.length) header.push('', 'Attachments:', ...req.attachments.map((a) => `- ${a}`))
  if (req.members?.length) header.push('', `Members: ${req.members.join(', ')}`)

  let prompt = clipText(header.join('\n'), CODEX_HANDOFF_LIMIT)
  const recent = (req.history ?? [])
    .filter((item) => item.id !== req.message.id)
    .slice(-10)
  if (recent.length) {
    const historyLines: string[] = []
    for (const item of [...recent].reverse()) {
      const who = item.senderBotId ?? item.from
      const row = `${new Date(item.at).toISOString()} ${who}: ${formatBotMessageBody(item).slice(0, 500)}`
      if (prompt.length + historyLines.join('\n').length + row.length + 24 > CODEX_HANDOFF_LIMIT) break
      historyLines.unshift(row)
    }
    if (historyLines.length) {
      prompt += '\n\nRecent room history:\n' + historyLines.join('\n')
    }
  }
  return prompt
}

export type ParsedExecJsonl = {
  sessionId?: string
  lastAgentMessage?: string
  mcpReplied: boolean
  errors: string[]
}

function isPodpostReplyTool(name: unknown): boolean {
  if (typeof name !== 'string') return false
  return name === 'podpost_reply' || name.endsWith('__podpost_reply') || name.endsWith('.podpost_reply') || name.endsWith('/podpost_reply')
}

export function parseExecJsonl(stdout: string): ParsedExecJsonl {
  let sessionId: string | undefined
  let lastAgentMessage: string | undefined
  let mcpReplied = false
  const errors: string[] = []

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('{')) continue
    let event: Record<string, unknown>
    try {
      event = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    if (event.type === 'thread.started' && typeof event.thread_id === 'string' && event.thread_id.trim()) {
      sessionId = event.thread_id.trim()
    } else if (typeof event.session_id === 'string' && event.session_id.trim() && !sessionId) {
      sessionId = event.session_id.trim()
    }

    const item = event.item && typeof event.item === 'object' ? (event.item as Record<string, unknown>) : null
    if (event.type === 'item.completed' && item) {
      if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
        lastAgentMessage = item.text.trim()
      }
      if (
        (item.type === 'mcp_tool_call' || item.type === 'tool_call') &&
        isPodpostReplyTool(item.tool ?? item.name) &&
        item.status !== 'failed' &&
        item.is_error !== true &&
        !item.error
      ) {
        mcpReplied = true
      }
    }

    if (event.type === 'agent_message' && typeof event.message === 'string' && event.message.trim()) {
      lastAgentMessage = event.message.trim()
    }
    if (event.type === 'mcp_tool_call_end' && isPodpostReplyTool(event.tool ?? event.name) && !event.error) {
      mcpReplied = true
    }
    if (event.type === 'error' && typeof event.message === 'string') {
      errors.push(event.message)
    }
  }

  return { sessionId, lastAgentMessage, mcpReplied, errors }
}

// ── Main CodexAdapter Class ──────────────────────────────────────────────────

export class CodexAdapter {
  private readonly platform: NodeJS.Platform
  private readonly home: string
  private readonly env: Record<string, string | undefined>
  private readonly codexBinSetting?: string
  private readonly codexHomeDir: string
  private readonly runner: SpawnRunner
  private readonly isExecutable: (filePath: string) => boolean
  private readonly readDir: (dirPath: string) => string[]
  private readonly launchInteractiveImpl?: (spec: CodexInteractiveLaunchSpec) => Promise<{ pid?: number; launched: boolean }>
  private cachedCli: CodexCliInfo | null = null

  constructor(options: CodexAdapterOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.home = options.home ?? homedir()
    this.env = options.env ?? process.env
    this.codexBinSetting = options.codexBin
    this.codexHomeDir = resolveCodexHome({
      codexHome: options.codexHome,
      home: this.home,
      env: this.env,
      platform: this.platform
    })
    this.runner = options.runner ?? createProcessRunner(this.platform)
    this.isExecutable = options.isExecutable ?? ((p) => defaultIsExecutable(p, this.platform))
    this.readDir = options.readDir ?? defaultReadDir
    this.launchInteractiveImpl = options.launchInteractive
  }

  get codexHome(): string {
    return this.codexHomeDir
  }

  clearCache(): void {
    this.cachedCli = null
  }

  private buildSubprocessEnv(): Record<string, string | undefined> {
    return {
      ...this.env,
      HOME: this.home,
      CODEX_HOME: this.codexHomeDir
    }
  }

  async resolveCli(force = false): Promise<CodexCliInfo> {
    if (!force && this.cachedCli) return this.cachedCli
    const candidates = codexCandidates({
      codexBin: this.codexBinSetting,
      home: this.home,
      env: this.env,
      platform: this.platform,
      readDir: this.readDir
    })
    let lastReason = 'Codex CLI not found in PATH, nvm, fnm, volta, or Homebrew'
    for (const candidate of candidates) {
      if (!this.isExecutable(candidate.bin)) continue
      try {
        const res = await this.runner({
          bin: candidate.bin,
          args: ['--version'],
          env: this.buildSubprocessEnv(),
          timeoutMs: DEFAULT_PROBE_TIMEOUT_MS
        })
        if (res.timedOut) {
          lastReason = `Codex CLI timed out during --version check (${candidate.bin})`
          continue
        }
        const combined = `${res.stdout}\n${res.stderr}`.trim()
        if (res.code === 0 && /codex/i.test(combined)) {
          this.cachedCli = {
            found: true,
            bin: candidate.bin,
            source: candidate.source,
            version: parseCodexVersion(combined)
          }
          return this.cachedCli
        }
        lastReason = `Executable did not identify as Codex CLI (${candidate.bin})`
      } catch (error) {
        lastReason = error instanceof Error ? error.message : String(error)
      }
    }
    this.cachedCli = { found: false, reason: lastReason }
    return this.cachedCli
  }

  private async requireCli(): Promise<string> {
    const info = await this.resolveCli()
    if (!info.found || !info.bin) {
      throw new CodexAdapterError('codex_cli_missing', info.reason || 'Codex CLI not found')
    }
    return info.bin
  }

  async discoverTargets(forceProbe = false): Promise<CodexDiscoveryResult> {
    const cli = await this.resolveCli(forceProbe)
    const { sessions, workspaces } = readCodexSessionsAndWorkspaces(this.codexHomeDir, this.platform)
    return {
      available: cli.found,
      cli,
      codexHome: this.codexHomeDir,
      workspaces,
      sessions
    }
  }

  private async runExecAndCapture(
    bin: string,
    buildArgs: (outputFile: string) => string[],
    prompt: string,
    cwd: string | undefined,
    timeoutMs: number
  ): Promise<{ finalMessage: string; parsed: ParsedExecJsonl; exitCode: number | null; stderr: string }> {
    const scratchDir = await mkdtemp(join(tmpdir(), 'podpost-codex-'))
    const outputFile = join(scratchDir, 'last-message.txt')
    try {
      const args = buildArgs(outputFile)
      const res = await this.runner({
        bin,
        args,
        cwd,
        stdin: prompt,
        env: this.buildSubprocessEnv(),
        timeoutMs
      })
      if (res.timedOut) {
        throw new CodexAdapterError('timeout', `Codex execution timed out after ${Math.round(timeoutMs / 1000)}s`)
      }
      const parsed = parseExecJsonl(res.stdout)
      let fileMessage = ''
      try {
        fileMessage = (await readFile(outputFile, 'utf8')).trim()
      } catch {
        // Output file is optional if the model exited early or only wrote JSONL.
      }
      const plainStdout = res.stdout
        .split(/\r?\n/)
        .filter((line) => line.trim() && !line.trim().startsWith('{'))
        .join('\n')
        .trim()
      const finalMessage = fileMessage || parsed.lastAgentMessage || plainStdout
      return { finalMessage, parsed, exitCode: res.code, stderr: res.stderr }
    } finally {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  private async maybeSendFallbackReply(
    req: CodexHandoffRequest,
    finalMessage: string,
    mcpRepliedFromStream: boolean
  ): Promise<{ mcpReplied: boolean; fallbackReplied: boolean }> {
    if (!req.autoReply || req.contextOnly) {
      return { mcpReplied: mcpRepliedFromStream, fallbackReplied: false }
    }
    let mcpReplied = mcpRepliedFromStream
    if (!mcpReplied && req.card.id && req.detectMcpReply) {
      try {
        mcpReplied = await req.detectMcpReply(req.card.id)
      } catch {
        mcpReplied = false
      }
    }
    if (mcpReplied || !finalMessage.trim() || !req.sendFallbackReply) {
      return { mcpReplied, fallbackReplied: false }
    }
    const baseTitle = req.card.title.trim()
    const replyTitle = /^Re:/i.test(baseTitle) ? baseTitle : `Re: ${baseTitle}`
    await req.sendFallbackReply({
      cardId: req.card.id,
      roomId: req.card.roomId,
      title: replyTitle,
      content: finalMessage.trim(),
      tags: ['agent-result'],
      markHandled: true
    })
    return { mcpReplied: false, fallbackReplied: true }
  }

  async handoff(req: CodexHandoffRequest): Promise<CodexHandoffResult> {
    const bin = await this.requireCli()
    const mode: CodexHandoffMode = req.mode ?? (req.sessionId ? 'existing' : 'new-exec')
    const prompt = formatCardPrompt(req.card, {
      autoReply: req.autoReply,
      contextOnly: req.contextOnly,
      note: req.note
    })

    if (mode === 'existing') {
      if (!req.sessionId) {
        throw new CodexAdapterError('invalid_session_id', 'Existing-session handoff requires sessionId')
      }
      const sessionId = assertSafeSessionId(req.sessionId)
      const safeCwd = req.cwd ? assertSafePath(req.cwd, this.platform) : undefined
      const queueArgs = buildQueueArgs({
        sessionId,
        message: prompt,
        cwd: safeCwd,
        resumeAfterQueue: req.resumeAfterQueue,
        profile: req.profile,
        platform: this.platform
      })

      const queueRes = await this.runner({
        bin,
        args: queueArgs,
        cwd: safeCwd,
        env: this.buildSubprocessEnv(),
        timeoutMs: req.timeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS
      })

      if (!queueRes.timedOut && queueRes.code === 0) {
        const warnings = queueRes.stderr.trim() ? [queueRes.stderr.trim()] : undefined
        return {
          ok: true,
          method: 'queue',
          sessionId,
          cwd: safeCwd,
          delivered: true,
          argv: queueArgs,
          ...(warnings ? { warnings } : {})
        }
      }

      if (req.fallbackToExecResume === false) {
        const detail = queueRes.timedOut
          ? 'codex queue timed out'
          : (queueRes.stderr || queueRes.stdout || `exit code ${queueRes.code}`).trim()
        throw new CodexAdapterError('queue_failed', `codex queue failed: ${detail}`)
      }

      // Fallback: `codex exec resume --json -o <file> -- <sessionId> -`
      const resumeWarning = `codex queue failed (${(queueRes.stderr || queueRes.stdout || `code ${queueRes.code}`).trim()}); fell back to codex exec resume`
      const execOut = await this.runExecAndCapture(
        bin,
        (outputFile) => buildExecResumeArgs({
          sessionId,
          outputFile,
          model: req.model,
          skipGitRepoCheck: req.skipGitRepoCheck,
          platform: this.platform
        }),
        prompt,
        safeCwd,
        req.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS
      )
      if (execOut.exitCode !== 0) {
        const reason = execOut.parsed.errors[0] || execOut.stderr.trim() || `exit code ${execOut.exitCode}`
        throw new CodexAdapterError('exec_failed', `codex exec resume failed: ${reason}`)
      }
      const replyState = await this.maybeSendFallbackReply(req, execOut.finalMessage, execOut.parsed.mcpReplied)
      return {
        ok: true,
        method: 'exec-resume',
        sessionId: execOut.parsed.sessionId || sessionId,
        cwd: safeCwd,
        delivered: true,
        finalMessage: execOut.finalMessage,
        mcpReplied: replyState.mcpReplied,
        fallbackReplied: replyState.fallbackReplied,
        warnings: [resumeWarning]
      }
    }

    const safeCwd = assertSafePath(req.cwd || this.home, this.platform)

    if (mode === 'new-interactive') {
      const args = buildInteractiveArgs({
        cwd: safeCwd,
        prompt,
        model: req.model,
        profile: req.profile,
        platform: this.platform
      })
      const spec: CodexInteractiveLaunchSpec = {
        bin,
        args,
        cwd: safeCwd,
        env: this.buildSubprocessEnv()
      }
      const launcher = req.launchInteractive ?? this.launchInteractiveImpl
      if (launcher) {
        const launched = await launcher(spec)
        return {
          ok: launched.launched,
          method: 'interactive',
          cwd: safeCwd,
          delivered: launched.launched,
          pid: launched.pid,
          argv: args
        }
      }
      const child = spawn(bin, args, {
        cwd: safeCwd,
        env: spec.env,
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false
      })
      child.unref()
      return {
        ok: true,
        method: 'interactive',
        cwd: safeCwd,
        delivered: true,
        pid: child.pid,
        argv: args
      }
    }

    // Default: `new-exec` background execution via `codex exec`
    const execOut = await this.runExecAndCapture(
      bin,
      (outputFile) => buildExecArgs({
        cwd: safeCwd,
        outputFile,
        model: req.model,
        sandbox: req.sandbox,
        profile: req.profile,
        skipGitRepoCheck: req.skipGitRepoCheck,
        platform: this.platform
      }),
      prompt,
      safeCwd,
      req.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS
    )
    if (execOut.exitCode !== 0) {
      const reason = execOut.parsed.errors[0] || execOut.stderr.trim() || `exit code ${execOut.exitCode}`
      throw new CodexAdapterError('exec_failed', `codex exec failed: ${reason}`)
    }
    const replyState = await this.maybeSendFallbackReply(req, execOut.finalMessage, execOut.parsed.mcpReplied)
    return {
      ok: true,
      method: 'exec',
      sessionId: execOut.parsed.sessionId,
      cwd: safeCwd,
      delivered: true,
      finalMessage: execOut.finalMessage,
      mcpReplied: replyState.mcpReplied,
      fallbackReplied: replyState.fallbackReplied
    }
  }

  async runBotTrigger(req: CodexBotTriggerRequest): Promise<CodexBotTriggerResult> {
    const bin = await this.requireCli()
    const safeCwd = assertSafePath(req.cwd, this.platform)
    const prompt = formatBotTriggerPrompt(req)

    const execOut = await this.runExecAndCapture(
      bin,
      (outputFile) => buildExecArgs({
        cwd: safeCwd,
        outputFile,
        model: req.model,
        sandbox: req.sandbox,
        profile: req.profile,
        skipGitRepoCheck: req.skipGitRepoCheck,
        platform: this.platform
      }),
      prompt,
      safeCwd,
      req.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS
    )
    if (execOut.exitCode !== 0) {
      const reason = execOut.parsed.errors[0] || execOut.stderr.trim() || `exit code ${execOut.exitCode}`
      throw new CodexAdapterError('exec_failed', `Bot codex exec failed: ${reason}`)
    }
    const replyText = execOut.finalMessage.trim()
    if (!replyText) {
      throw new CodexAdapterError('empty_reply', 'Codex completed without producing a reply message')
    }
    let replied = false
    if (req.sendRoomReply) {
      await req.sendRoomReply({
        roomId: req.roomId,
        replyToMessageId: req.message.id,
        triggerId: req.triggerId,
        botName: req.botName,
        text: replyText
      })
      replied = true
    }
    return {
      ok: true,
      roomId: req.roomId,
      replyToMessageId: req.message.id,
      triggerId: req.triggerId,
      sessionId: execOut.parsed.sessionId,
      replyText,
      replied
    }
  }
}

export function createCodexAdapter(options?: CodexAdapterOptions): CodexAdapter {
  return new CodexAdapter(options)
}
