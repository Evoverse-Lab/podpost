import { spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'

const requireFromHere = createRequire(import.meta.url)

const HANDOFF_CARD_LIMIT = 8000
const MAX_JSONL_FULL_READ_BYTES = 256 * 1024
const JSONL_HEAD_BYTES = 64 * 1024
const JSONL_TAIL_BYTES = 128 * 1024
const DEFAULT_EXEC_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_CLI_PROBE_TIMEOUT_MS = 3000

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/
const ALLOWED_PERMISSION_MODES = new Set([
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'manual',
  'dontAsk',
  'plan'
])

export type ClaudePermissionMode =
  | 'acceptEdits'
  | 'auto'
  | 'bypassPermissions'
  | 'manual'
  | 'dontAsk'
  | 'plan'

export type ClaudeExecutionMode = 'background' | 'interactive'
export type ClaudeHandoffMode = 'process' | 'context'
export type ClaudeTerminalApp =
  | 'auto'
  | 'terminal'
  | 'iterm'
  | 'wt'
  | 'powershell'
  | 'cmd'
  | 'gnome-terminal'
  | 'konsole'
  | 'kitty'
  | 'alacritty'
  | 'xfce4-terminal'
  | 'xterm'

export interface ClaudeCliInfo {
  available: boolean
  executablePath: string | null
  version: string | null
  reason?: string
}

export interface ClaudeSessionTarget {
  sessionId: string
  cwd: string
  projectName: string
  gitBranch: string | null
  title: string
  updatedAt: number
  messageCount: number
  filePath: string
}

export interface ClaudeProjectTarget {
  cwd: string
  name: string
  gitBranch: string | null
  lastActiveAt: number
  sessionCount: number
  sessions: ClaudeSessionTarget[]
}

export interface ClaudeDiscoveryTargetItem {
  id: string
  kind: 'new-session' | 'resume-session'
  label: string
  subtitle: string
  cwd: string
  gitBranch: string | null
  sessionId?: string
  updatedAt: number
}

export interface ClaudeDiscoveryResult {
  hostId: 'claude-code'
  displayName: 'Claude Code'
  cli: ClaudeCliInfo
  projects: ClaudeProjectTarget[]
  sessions: ClaudeSessionTarget[]
  targets: ClaudeDiscoveryTargetItem[]
}

export interface ClaudeCardAttachment {
  id?: string
  name: string
  mime?: string
  size?: number
  path?: string
}

export interface ClaudeCardPayload {
  title: string
  content: string
  kind?: 'info' | 'todo'
  tags?: string[]
}

export interface ClaudeCardHandoffRequest {
  cardId: string
  roomId?: string
  card: ClaudeCardPayload
  from?: string
  attachments?: ClaudeCardAttachment[]
  note?: string
  mode?: ClaudeHandoffMode
  cwd: string
  sessionId?: string
  executionMode?: ClaudeExecutionMode
  autoReply?: boolean
  model?: string
  permissionMode?: ClaudePermissionMode
  allowedTools?: string[]
  pluginDir?: string
  mcpConfig?: string
  timeoutMs?: number
  terminalApp?: ClaudeTerminalApp
}

export interface ClaudeReplyClient {
  reply(input: {
    id: string
    roomId?: string
    text: string
    files?: string[]
    noStatus?: boolean
  }): Promise<{ messageId?: string; handled?: unknown; status?: unknown }>
  hasReplied?(cardId: string, roomId?: string): Promise<boolean>
}

export interface ClaudeRoomReplyClient {
  sendRoomReply(input: {
    roomId: string
    replyToMessageId?: string
    botId: string
    botName: string
    text: string
  }): Promise<{ messageId?: string }>
}

export interface ClaudeHandoffResult {
  ok: boolean
  mode: ClaudeHandoffMode
  executionMode: ClaudeExecutionMode
  cwd: string
  sessionId: string | null
  resumed: boolean
  output: string
  replyStatus: 'replied_by_agent' | 'replied_by_host' | 'skipped' | 'failed'
  replyMessageId?: string
  replyError?: string
  terminalApp?: string
  argv?: string[]
  pid?: number
  exitCode?: number | null
  stderr?: string
  error?: string
  durationMs: number
}

export interface ClaudeBotConfig {
  botId: string
  botName: string
  cwd: string
  model?: string
  permissionMode?: ClaudePermissionMode
  allowedTools?: string[]
  pluginDir?: string
  mcpConfig?: string
  systemPrompt?: string
  timeoutMs?: number
}

export interface ClaudeBotHistoryEntry {
  from: string
  at: number
  text: string
}

export interface ClaudeBotTriggerRequest {
  roomId: string
  roomName: string
  messageId: string
  requestedBy: string
  text: string
  cardTitle?: string
  attachments?: ClaudeCardAttachment[]
  history?: ClaudeBotHistoryEntry[]
  members?: string[]
}

export interface ClaudeBotTriggerResult {
  ok: boolean
  botId: string
  botName: string
  roomId: string
  replyToMessageId: string
  sessionId: string | null
  output: string
  delivered: boolean
  replyMessageId?: string
  error?: string
  durationMs: number
}

export interface ClaudeProcessRunOptions {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string | undefined>
  stdinText?: string
  timeoutMs: number
}

export interface ClaudeProcessRunResult {
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export interface ClaudeSpawnDetachedOptions {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string | undefined>
}

export interface ClaudeAdapterOptions {
  platform?: NodeJS.Platform
  homeDir?: string
  claudeConfigDir?: string
  env?: Record<string, string | undefined>
  cliPath?: string
  extraWorkspaces?: string[]
  defaultPluginDir?: string
  defaultMcpConfig?: string
  replyClient?: ClaudeReplyClient
  roomReplyClient?: ClaudeRoomReplyClient
  runProcess?: (opts: ClaudeProcessRunOptions) => Promise<ClaudeProcessRunResult>
  spawnDetached?: (opts: ClaudeSpawnDetachedOptions) => Promise<{ pid?: number }>
  probeVersion?: boolean
}

export interface DiscoverTargetsOptions {
  maxProjects?: number
  maxSessionsPerProject?: number
  maxTotalSessions?: number
  extraWorkspaces?: string[]
  probeVersion?: boolean
}

export interface TerminalLaunchSpec {
  terminalApp: string
  command: string
  args: string[]
  cwd: string
}

function createCodedError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

/**
 * Strictly validates a Claude Code session ID to prevent flag injection (`--...`),
 * path traversal (`..`), whitespace, and shell metacharacters.
 */
export function isValidSessionId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed !== value) return false
  if (trimmed.startsWith('-') || trimmed.includes('..')) return false
  return UUID_RE.test(trimmed) || SAFE_SESSION_ID_RE.test(trimmed)
}

export function assertValidSessionId(value: unknown): string {
  if (!isValidSessionId(value)) {
    throw createCodedError(
      'invalid_session_id',
      'Invalid Claude Code sessionId: must be a UUID or safe alphanumeric identifier without leading dashes.'
    )
  }
  return value
}

export function assertValidWorkingDir(cwd: string, pathMod: path.PlatformPath = path): string {
  if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
    throw createCodedError('invalid_cwd', 'Working directory must be a non-empty path.')
  }
  if (!pathMod.isAbsolute(cwd)) {
    throw createCodedError('invalid_cwd', `Working directory must be an absolute path: ${cwd}`)
  }
  let stat: fs.Stats
  try {
    stat = fs.statSync(cwd)
  } catch {
    throw createCodedError('missing_cwd', `Working directory does not exist: ${cwd}`)
  }
  if (!stat.isDirectory()) {
    throw createCodedError('invalid_cwd', `Working directory is not a directory: ${cwd}`)
  }
  return pathMod.normalize(cwd)
}

function assertValidModel(model: string): string {
  if (!SAFE_MODEL_RE.test(model) || model.startsWith('-') || model.includes('..')) {
    throw createCodedError('invalid_model', `Invalid Claude model identifier: ${model}`)
  }
  return model
}

function assertValidPermissionMode(mode: string): ClaudePermissionMode {
  if (!ALLOWED_PERMISSION_MODES.has(mode)) {
    throw createCodedError('invalid_permission_mode', `Unsupported Claude permission mode: ${mode}`)
  }
  return mode as ClaudePermissionMode
}

function assertValidAllowedTools(tools: string[]): string[] {
  const cleaned: string[] = []
  for (const tool of tools) {
    if (typeof tool !== 'string' || !tool.trim() || tool.startsWith('-') || /[\r\n\0]/.test(tool)) {
      throw createCodedError('invalid_allowed_tools', `Invalid allowed tool specification: ${String(tool)}`)
    }
    cleaned.push(tool.trim())
  }
  return cleaned
}

function assertSafeFlagPath(filePath: string, label: string): string {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.startsWith('-') || /[\r\n\0]/.test(filePath)) {
    throw createCodedError('invalid_path', `Invalid ${label} path.`)
  }
  return filePath.trim()
}

function sanitizeEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') continue
    clean[key] = value
  }
  return clean
}

function envValue(env: Record<string, string | undefined>, key: string, isWindows: boolean): string | undefined {
  if (env[key]) return env[key]
  if (!isWindows) return undefined
  const upper = key.toUpperCase()
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() === upper && value) return value
  }
  return undefined
}

function splitPathEntries(rawPath: string | undefined, delimiter: string): string[] {
  if (!rawPath) return []
  const entries: string[] = []
  let quoted = false
  let start = 0
  for (let i = 0; i <= rawPath.length; i += 1) {
    if (rawPath[i] === '"') quoted = !quoted
    if (quoted || (i < rawPath.length && rawPath[i] !== delimiter)) continue
    const token = rawPath.slice(start, i).trim().replace(/^"(.*)"$/, '$1')
    if (token) entries.push(token)
    start = i + 1
  }
  return entries
}

function parseSemverTuple(name: string): [number, number, number] {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(name)
  if (!match) return [0, 0, 0]
  return [Number(match[1] || 0), Number(match[2] || 0), Number(match[3] || 0)]
}

function collectNvmBinDirs(homeDir: string, env: Record<string, string | undefined>, pathMod: path.PlatformPath): string[] {
  const nvmDir = env.NVM_DIR || pathMod.join(homeDir, '.nvm')
  const versionsDir = pathMod.join(nvmDir, 'versions', 'node')
  let entries: string[]
  try {
    entries = fs.readdirSync(versionsDir)
  } catch {
    return []
  }
  return entries
    .sort((a, b) => {
      const va = parseSemverTuple(a)
      const vb = parseSemverTuple(b)
      return (vb[0] - va[0]) || (vb[1] - va[1]) || (vb[2] - va[2])
    })
    .map(version => pathMod.join(versionsDir, version, 'bin'))
}

function isExecutableFile(filePath: string, isWindows: boolean): boolean {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    if (!isWindows) fs.accessSync(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function detectClaudeCli(options: {
  platform?: NodeJS.Platform
  homeDir?: string
  env?: Record<string, string | undefined>
  cliPath?: string
  probeVersion?: boolean
  isFileExecutable?: (filePath: string) => boolean
  includeSystemDirs?: boolean
} = {}): ClaudeCliInfo {
  const platform = options.platform ?? process.platform
  const isWindows = platform === 'win32'
  const pathMod = isWindows ? path.win32 : path.posix
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? os.homedir()
  const includeSystemDirs = options.includeSystemDirs !== false
  const checkExecutable = options.isFileExecutable ?? ((filePath: string) => isExecutableFile(filePath, isWindows))

  const explicit = options.cliPath || envValue(env, 'PODPOST_CLAUDE_BIN', isWindows) || envValue(env, 'CLAUDE_BIN', isWindows)
  const candidates: string[] = []
  if (explicit && !explicit.startsWith('-') && !explicit.includes('\0')) {
    candidates.push(explicit)
  }

  const rawPath = envValue(env, 'PATH', isWindows)
  const pathDirs = splitPathEntries(rawPath, pathMod.delimiter)
  const extraDirs: string[] = isWindows
    ? [
        envValue(env, 'APPDATA', true) ? pathMod.join(envValue(env, 'APPDATA', true)!, 'npm') : '',
        envValue(env, 'LOCALAPPDATA', true) ? pathMod.join(envValue(env, 'LOCALAPPDATA', true)!, 'Programs', 'claude') : '',
        pathMod.join(homeDir, '.local', 'bin'),
        pathMod.join(homeDir, '.claude', 'local'),
        pathMod.join(envValue(env, 'VOLTA_HOME', true) || pathMod.join(homeDir, '.volta'), 'bin')
      ]
    : [
        ...(includeSystemDirs ? (platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : ['/usr/local/bin', '/snap/bin']) : []),
        pathMod.join(homeDir, '.local', 'bin'),
        pathMod.join(homeDir, '.claude', 'local'),
        pathMod.join(homeDir, '.npm-global', 'bin'),
        pathMod.join(env.VOLTA_HOME || pathMod.join(homeDir, '.volta'), 'bin'),
        pathMod.join(homeDir, '.asdf', 'shims'),
        ...collectNvmBinDirs(homeDir, env, pathMod),
        ...(includeSystemDirs ? ['/usr/bin'] : [])
      ]

  const seenDirs = new Set<string>()
  const names = isWindows ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude']
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (!dir) continue
    const normalized = pathMod.normalize(dir)
    const key = isWindows ? normalized.toLowerCase() : normalized
    if (seenDirs.has(key)) continue
    seenDirs.add(key)
    for (const name of names) {
      candidates.push(pathMod.join(normalized, name))
    }
  }

  let executablePath: string | null = null
  for (const candidate of candidates) {
    if (checkExecutable(candidate)) {
      executablePath = candidate
      break
    }
  }

  if (!executablePath) {
    return {
      available: false,
      executablePath: null,
      version: null,
      reason: 'claude CLI not found in PATH or standard installation directories'
    }
  }

  let version: string | null = null
  if (options.probeVersion !== false) {
    try {
      const execSpec = resolveExecutableInvocation(executablePath, ['--version'], platform, env)
      const result = spawnSync(execSpec.command, execSpec.args, {
        env: sanitizeEnv(env),
        encoding: 'utf8',
        timeout: DEFAULT_CLI_PROBE_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true
      })
      if (result.status === 0 && typeof result.stdout === 'string') {
        const line = result.stdout.trim().split(/\r?\n/)[0]?.trim()
        if (line) version = line
      }
    } catch {
      // Keep available=true even if version probe fails or times out.
    }
  }

  return { available: true, executablePath, version }
}

function resolveExecutableInvocation(
  executablePath: string,
  args: string[],
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>
): { command: string; args: string[] } {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(executablePath)) {
    const comspec = envValue(env, 'ComSpec', true) || 'cmd.exe'
    return {
      command: comspec,
      args: ['/d', '/s', '/c', executablePath, ...args]
    }
  }
  return { command: executablePath, args }
}

function normalizeSingleLine(text: string, maxLength = 120): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxLength) return cleaned
  return cleaned.slice(0, maxLength - 1).trimEnd() + '…'
}

function extractUserMessageText(record: Record<string, unknown>): string | null {
  if (record.isMeta === true || record.isSidechain === true) return null
  const msg = record.message as Record<string, unknown> | undefined
  if (!msg || typeof msg !== 'object') return null
  const content = msg.content
  if (typeof content === 'string') {
    const stripped = content.replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, '').trim()
    return stripped || null
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string' && part.trim()) return part.trim()
      if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'text') {
        const text = (part as Record<string, unknown>).text
        if (typeof text === 'string' && text.trim()) {
          const stripped = text.replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, '').trim()
          if (stripped) return stripped
        }
      }
    }
  }
  return null
}

function readJsonlHeadAndTail(filePath: string): { lines: string[]; mtimeMs: number } {
  const stat = fs.statSync(filePath)
  if (stat.size <= MAX_JSONL_FULL_READ_BYTES) {
    const text = fs.readFileSync(filePath, 'utf8')
    return { lines: text.split(/\r?\n/).filter(Boolean), mtimeMs: stat.mtimeMs }
  }
  const fd = fs.openSync(filePath, 'r')
  try {
    const headBuf = Buffer.alloc(JSONL_HEAD_BYTES)
    const headRead = fs.readSync(fd, headBuf, 0, JSONL_HEAD_BYTES, 0)
    const tailOffset = Math.max(0, stat.size - JSONL_TAIL_BYTES)
    const tailBuf = Buffer.alloc(stat.size - tailOffset)
    const tailRead = fs.readSync(fd, tailBuf, 0, tailBuf.length, tailOffset)

    const headLines = headBuf.subarray(0, headRead).toString('utf8').split(/\r?\n/)
    // Drop possibly truncated trailing line from head and leading line from tail.
    if (headLines.length > 1) headLines.pop()
    const tailLines = tailBuf.subarray(0, tailRead).toString('utf8').split(/\r?\n/)
    if (tailLines.length > 1) tailLines.shift()
    return {
      lines: [...headLines, ...tailLines].filter(Boolean),
      mtimeMs: stat.mtimeMs
    }
  } finally {
    fs.closeSync(fd)
  }
}

function readGitBranchFromDir(cwd: string): string | null {
  try {
    const headPath = path.join(cwd, '.git', 'HEAD')
    const stat = fs.statSync(headPath)
    if (!stat.isFile()) return null
    const content = fs.readFileSync(headPath, 'utf8').trim()
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(content)
    if (refMatch) return refMatch[1].trim()
    if (/^[0-9a-f]{7,40}$/i.test(content)) return content.slice(0, 8)
  } catch {
    // Worktree .git file or non-git directory.
    try {
      const dotGitPath = path.join(cwd, '.git')
      if (fs.statSync(dotGitPath).isFile()) {
        const pointer = fs.readFileSync(dotGitPath, 'utf8').trim()
        const match = /^gitdir:\s*(.+)$/.exec(pointer)
        if (match) {
          const gitDir = path.isAbsolute(match[1].trim())
            ? match[1].trim()
            : path.resolve(cwd, match[1].trim())
          const headContent = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
          const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(headContent)
          if (refMatch) return refMatch[1].trim()
        }
      }
    } catch {
      return null
    }
  }
  return null
}

function loadHistoryIndex(claudeConfigDir: string): Map<string, { display?: string; project?: string; timestamp?: number }> {
  const index = new Map<string, { display?: string; project?: string; timestamp?: number }>()
  const historyPath = path.join(claudeConfigDir, 'history.jsonl')
  if (!fs.existsSync(historyPath)) return index
  try {
    const { lines } = readJsonlHeadAndTail(historyPath)
    for (const line of lines) {
      try {
        const row = JSON.parse(line) as Record<string, unknown>
        const sid = typeof row.sessionId === 'string' ? row.sessionId : ''
        if (!isValidSessionId(sid)) continue
        const prev = index.get(sid)
        const ts = typeof row.timestamp === 'number' ? row.timestamp : undefined
        if (!prev || (ts ?? 0) >= (prev.timestamp ?? 0)) {
          index.set(sid, {
            display: typeof row.display === 'string' ? row.display : prev?.display,
            project: typeof row.project === 'string' ? row.project : prev?.project,
            timestamp: ts ?? prev?.timestamp
          })
        }
      } catch {
        // Skip malformed history line.
      }
    }
  } catch {
    // Ignore unreadable history.jsonl.
  }
  return index
}

export function parseSessionJsonl(
  filePath: string,
  historyFallback?: { display?: string; project?: string; timestamp?: number }
): ClaudeSessionTarget | null {
  let lines: string[]
  let mtimeMs: number
  try {
    const read = readJsonlHeadAndTail(filePath)
    lines = read.lines
    mtimeMs = read.mtimeMs
  } catch {
    return null
  }

  const fileStem = path.basename(filePath, '.jsonl')
  let sessionId = isValidSessionId(fileStem) ? fileStem : ''
  let cwd = ''
  let gitBranch: string | null = null
  let customTitle = ''
  let aiTitle = ''
  let lastPrompt = ''
  let firstUserPrompt = ''
  let latestTimestamp = 0
  let messageCount = 0

  for (const line of lines) {
    let record: Record<string, unknown>
    try {
      record = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (!record || typeof record !== 'object') continue

    if (typeof record.sessionId === 'string' && isValidSessionId(record.sessionId)) {
      sessionId = record.sessionId
    }
    if (typeof record.cwd === 'string' && record.cwd.trim()) {
      cwd = record.cwd.trim()
    }
    if (typeof record.gitBranch === 'string' && record.gitBranch.trim()) {
      gitBranch = record.gitBranch.trim()
    }
    if (typeof record.timestamp === 'string') {
      const parsed = Date.parse(record.timestamp)
      if (!Number.isNaN(parsed) && parsed > latestTimestamp) latestTimestamp = parsed
    } else if (typeof record.timestamp === 'number' && record.timestamp > latestTimestamp) {
      latestTimestamp = record.timestamp
    }

    const type = record.type
    if (type === 'custom-title' && typeof record.customTitle === 'string' && record.customTitle.trim()) {
      customTitle = record.customTitle.trim()
    } else if (type === 'ai-title' && typeof record.aiTitle === 'string' && record.aiTitle.trim()) {
      aiTitle = record.aiTitle.trim()
    } else if (type === 'last-prompt' && typeof record.lastPrompt === 'string' && record.lastPrompt.trim()) {
      lastPrompt = record.lastPrompt.trim()
    } else if (type === 'user') {
      messageCount += 1
      if (!firstUserPrompt) {
        const text = extractUserMessageText(record)
        if (text) firstUserPrompt = text
      }
    } else if (type === 'assistant') {
      messageCount += 1
    }
  }

  if (!cwd && historyFallback?.project) {
    cwd = historyFallback.project
  }
  if (!sessionId || !cwd) return null

  const normalizedCwd = path.normalize(cwd)
  try {
    if (!fs.statSync(normalizedCwd).isDirectory()) return null
  } catch {
    return null
  }

  const rawTitle =
    customTitle ||
    aiTitle ||
    lastPrompt ||
    firstUserPrompt ||
    historyFallback?.display ||
    `Session ${sessionId.slice(0, 8)}`
  const updatedAt = Math.max(latestTimestamp, historyFallback?.timestamp ?? 0, Math.round(mtimeMs))

  return {
    sessionId,
    cwd: normalizedCwd,
    projectName: path.basename(normalizedCwd) || normalizedCwd,
    gitBranch: gitBranch || readGitBranchFromDir(normalizedCwd),
    title: normalizeSingleLine(rawTitle, 120),
    updatedAt,
    messageCount,
    filePath
  }
}

export function discoverClaudeTargets(
  adapterOptions: Pick<ClaudeAdapterOptions, 'platform' | 'homeDir' | 'claudeConfigDir' | 'env' | 'cliPath' | 'extraWorkspaces' | 'probeVersion'> = {},
  options: DiscoverTargetsOptions = {}
): ClaudeDiscoveryResult {
  const platform = adapterOptions.platform ?? process.platform
  const isWindows = platform === 'win32'
  const env = adapterOptions.env ?? process.env
  const homeDir = adapterOptions.homeDir ?? os.homedir()
  const configDirEnv = envValue(env, 'CLAUDE_CONFIG_DIR', isWindows)
  const claudeConfigDir =
    adapterOptions.claudeConfigDir ||
    (configDirEnv && path.isAbsolute(configDirEnv) ? configDirEnv : path.join(homeDir, '.claude'))

  const cli = detectClaudeCli({
    platform,
    homeDir,
    env,
    cliPath: adapterOptions.cliPath,
    probeVersion: options.probeVersion ?? adapterOptions.probeVersion
  })

  const maxProjects = options.maxProjects ?? 25
  const maxSessionsPerProject = options.maxSessionsPerProject ?? 8
  const maxTotalSessions = options.maxTotalSessions ?? 50

  const historyIndex = loadHistoryIndex(claudeConfigDir)
  const projectsDir = path.join(claudeConfigDir, 'projects')
  const byProject = new Map<string, ClaudeProjectTarget>()
  const allSessions: ClaudeSessionTarget[] = []

  if (fs.existsSync(projectsDir)) {
    let projectDirs: fs.Dirent[] = []
    try {
      projectDirs = fs.readdirSync(projectsDir, { withFileTypes: true })
    } catch {
      projectDirs = []
    }

    for (const dirEntry of projectDirs) {
      if (!dirEntry.isDirectory()) continue
      const fullProjectDir = path.join(projectsDir, dirEntry.name)
      let files: fs.Dirent[] = []
      try {
        files = fs.readdirSync(fullProjectDir, { withFileTypes: true })
      } catch {
        continue
      }

      for (const fileEntry of files) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) continue
        const fullFile = path.join(fullProjectDir, fileEntry.name)
        const stem = path.basename(fileEntry.name, '.jsonl')
        const parsed = parseSessionJsonl(fullFile, historyIndex.get(stem))
        if (!parsed) continue
        allSessions.push(parsed)
      }
    }
  }

  allSessions.sort((a, b) => b.updatedAt - a.updatedAt)

  const dedupedSessions: ClaudeSessionTarget[] = []
  const seenSessions = new Set<string>()
  for (const session of allSessions) {
    if (seenSessions.has(session.sessionId)) continue
    seenSessions.add(session.sessionId)
    dedupedSessions.push(session)

    const key = isWindows ? session.cwd.toLowerCase() : session.cwd
    let project = byProject.get(key)
    if (!project) {
      project = {
        cwd: session.cwd,
        name: session.projectName,
        gitBranch: session.gitBranch,
        lastActiveAt: session.updatedAt,
        sessionCount: 0,
        sessions: []
      }
      byProject.set(key, project)
    }
    project.sessionCount += 1
    if (session.updatedAt > project.lastActiveAt) {
      project.lastActiveAt = session.updatedAt
      if (session.gitBranch) project.gitBranch = session.gitBranch
    }
    if (project.sessions.length < maxSessionsPerProject) {
      project.sessions.push(session)
    }
  }

  const extras = [...(adapterOptions.extraWorkspaces ?? []), ...(options.extraWorkspaces ?? [])]
  for (const rawCwd of extras) {
    if (!rawCwd || !path.isAbsolute(rawCwd)) continue
    const normalized = path.normalize(rawCwd)
    try {
      const stat = fs.statSync(normalized)
      if (!stat.isDirectory()) continue
      const key = isWindows ? normalized.toLowerCase() : normalized
      if (!byProject.has(key)) {
        byProject.set(key, {
          cwd: normalized,
          name: path.basename(normalized) || normalized,
          gitBranch: readGitBranchFromDir(normalized),
          lastActiveAt: Math.round(stat.mtimeMs),
          sessionCount: 0,
          sessions: []
        })
      }
    } catch {
      // Skip non-existent extra workspace.
    }
  }

  const projects = [...byProject.values()]
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    .slice(0, maxProjects)

  const sessions = dedupedSessions.slice(0, maxTotalSessions)
  const targets: ClaudeDiscoveryTargetItem[] = []
  for (const project of projects) {
    targets.push({
      id: `claude:new:${project.cwd}`,
      kind: 'new-session',
      label: `New session · ${project.name}`,
      subtitle: project.gitBranch ? `${project.cwd} (${project.gitBranch})` : project.cwd,
      cwd: project.cwd,
      gitBranch: project.gitBranch,
      updatedAt: project.lastActiveAt
    })
    for (const session of project.sessions) {
      targets.push({
        id: `claude:resume:${session.sessionId}`,
        kind: 'resume-session',
        label: session.title,
        subtitle: `${project.name}${session.gitBranch ? ` (${session.gitBranch})` : ''} · ${session.sessionId.slice(0, 8)}`,
        cwd: session.cwd,
        gitBranch: session.gitBranch,
        sessionId: session.sessionId,
        updatedAt: session.updatedAt
      })
    }
  }

  return {
    hostId: 'claude-code',
    displayName: 'Claude Code',
    cli,
    projects,
    sessions,
    targets
  }
}

function truncateText(text: string, limit: number): string {
  if (text.length <= limit) return text
  const suffix = '\n\n...(truncated)'
  return text.slice(0, Math.max(0, limit - suffix.length)) + suffix
}

export function buildCardHandoffPrompt(request: ClaudeCardHandoffRequest): string {
  const mode: ClaudeHandoffMode = request.mode ?? 'process'
  const autoReply = request.autoReply ?? (mode === 'process')
  const kind = request.card.kind ?? 'todo'
  const scope = request.roomId ? `Room ${request.roomId}` : 'Direct Message'

  const headerLines = [
    `[Podpost Context Card · ${kind.toUpperCase()}]`,
    `Card ID: ${request.cardId}`,
    `Scope: ${scope}`,
    ...(request.from ? [`From: ${request.from}`] : []),
    `Title: ${request.card.title.trim()}`
  ]

  if (request.card.tags?.length) {
    headerLines.push(`Tags: ${request.card.tags.join(', ')}`)
  }
  if (request.note?.trim()) {
    headerLines.push(`Handoff Note: ${request.note.trim()}`)
  }
  if (request.attachments?.length) {
    headerLines.push(
      'Attachments:\n' +
        request.attachments
          .map(item => {
            const meta = [item.mime, typeof item.size === 'number' ? `${item.size} B` : ''].filter(Boolean).join(', ')
            const location = item.path ? ` -> ${item.path}` : item.id ? ` (#${item.id})` : ''
            return `- ${item.name}${meta ? ` (${meta})` : ''}${location}`
          })
          .join('\n')
    )
  }

  const instructionLines: string[] = []
  if (mode === 'context') {
    instructionLines.push('This card is background context only. Read and incorporate it into your work; do NOT send a Podpost reply.')
  } else if (autoReply) {
    const roomParam = request.roomId ? `, room_id: "${request.roomId}"` : ''
    instructionLines.push(
      `Process this card in the current workspace. When finished, either call the Podpost MCP tool \`podpost_reply\` ({ id: "${request.cardId}"${roomParam}, text: "<concise structured summary>" }) directly, OR return your complete concise summary as your final response so Podpost can automatically post the Re: result card and mark the original card handled.`
    )
  } else {
    instructionLines.push('Process this card in the current workspace and summarize your findings clearly for the user.')
  }

  const body = request.card.content.trim()
  const full = [
    headerLines.join('\n'),
    instructionLines.join('\n'),
    '---',
    body
  ].join('\n\n')

  return truncateText(full, HANDOFF_CARD_LIMIT)
}

export function buildBotTriggerPrompt(bot: ClaudeBotConfig, trigger: ClaudeBotTriggerRequest): string {
  const lines = [
    `You are @${bot.botName}, a Podpost engineering Bot in room "${trigger.roomName}" (roomId: ${trigger.roomId}).`,
    'Respond with a clear, verified technical answer to the triggering request. Podpost will deliver your final response back to the room.',
    'Do NOT @mention other Bots in your reply.',
    '',
    `Triggered by: ${trigger.requestedBy}`,
    ...(trigger.cardTitle ? [`Card Title: ${trigger.cardTitle}`] : []),
    `Message:\n${trigger.text.trim()}`
  ]

  if (trigger.attachments?.length) {
    lines.push(
      '',
      'Attachments:',
      ...trigger.attachments.map(item => `- ${item.name}${item.mime ? ` (${item.mime})` : ''}${item.id ? ` #${item.id}` : ''}`)
    )
  }
  if (trigger.members?.length) {
    lines.push('', `Room Members: ${trigger.members.join(', ')}`)
  }
  if (trigger.history?.length) {
    lines.push('', 'Recent Room Context:')
    for (const entry of trigger.history.slice(-10)) {
      const iso = new Date(entry.at).toISOString()
      lines.push(`[${iso}] ${entry.from}: ${entry.text.slice(0, 500)}`)
    }
  }

  return truncateText(lines.join('\n'), HANDOFF_CARD_LIMIT)
}

export function buildClaudePrintArgs(options: {
  sessionId?: string
  model?: string
  permissionMode?: ClaudePermissionMode
  allowedTools?: string[]
  pluginDir?: string
  mcpConfig?: string
  appendSystemPrompt?: string
  outputFormat?: 'json' | 'text'
  prompt?: string
  noSessionPersistence?: boolean
}): string[] {
  const args: string[] = ['-p', '--output-format', options.outputFormat ?? 'json']
  if (options.sessionId !== undefined) {
    args.push('--resume', assertValidSessionId(options.sessionId))
  }
  if (options.model) {
    args.push('--model', assertValidModel(options.model))
  }
  if (options.permissionMode) {
    args.push('--permission-mode', assertValidPermissionMode(options.permissionMode))
  }
  if (options.allowedTools?.length) {
    args.push('--allowedTools', ...assertValidAllowedTools(options.allowedTools))
  }
  if (options.pluginDir) {
    args.push('--plugin-dir', assertSafeFlagPath(options.pluginDir, 'pluginDir'))
  }
  if (options.mcpConfig) {
    args.push('--mcp-config', assertSafeFlagPath(options.mcpConfig, 'mcpConfig'))
  }
  if (options.appendSystemPrompt) {
    if (options.appendSystemPrompt.includes('\0')) {
      throw createCodedError('invalid_prompt', 'System prompt must not contain NUL bytes.')
    }
    args.push('--append-system-prompt', options.appendSystemPrompt)
  }
  if (options.noSessionPersistence) {
    args.push('--no-session-persistence')
  }
  if (options.prompt !== undefined) {
    args.push('--', options.prompt)
  }
  return args
}

export function buildClaudeInteractiveArgs(options: {
  sessionId?: string
  model?: string
  permissionMode?: ClaudePermissionMode
  allowedTools?: string[]
  pluginDir?: string
  mcpConfig?: string
  prompt?: string
}): string[] {
  const args: string[] = []
  if (options.sessionId !== undefined) {
    args.push('--resume', assertValidSessionId(options.sessionId))
  }
  if (options.model) {
    args.push('--model', assertValidModel(options.model))
  }
  if (options.permissionMode) {
    args.push('--permission-mode', assertValidPermissionMode(options.permissionMode))
  }
  if (options.allowedTools?.length) {
    args.push('--allowedTools', ...assertValidAllowedTools(options.allowedTools))
  }
  if (options.pluginDir) {
    args.push('--plugin-dir', assertSafeFlagPath(options.pluginDir, 'pluginDir'))
  }
  if (options.mcpConfig) {
    args.push('--mcp-config', assertSafeFlagPath(options.mcpConfig, 'mcpConfig'))
  }
  if (options.prompt !== undefined && options.prompt.trim()) {
    args.push('--', options.prompt)
  }
  return args
}

function posixShellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg
  return "'" + arg.replace(/'/g, "'\\''") + "'"
}

function findLinuxTerminal(
  preferred: ClaudeTerminalApp,
  env: Record<string, string | undefined>
): { name: string; bin: string } | null {
  const order =
    preferred !== 'auto'
      ? [preferred]
      : ['kitty', 'alacritty', 'gnome-terminal', 'konsole', 'xfce4-terminal', 'xterm']
  const dirs = splitPathEntries(env.PATH, ':').concat(['/usr/bin', '/usr/local/bin'])
  for (const name of order) {
    for (const dir of dirs) {
      const candidate = path.posix.join(dir, name)
      if (isExecutableFile(candidate, false)) return { name, bin: candidate }
    }
  }
  return null
}

function findWindowsTerminal(
  preferred: ClaudeTerminalApp,
  env: Record<string, string | undefined>
): { name: string; bin: string } {
  const dirs = splitPathEntries(envValue(env, 'PATH', true), ';')
  const localAppData = envValue(env, 'LOCALAPPDATA', true)
  if (localAppData) dirs.push(path.win32.join(localAppData, 'Microsoft', 'WindowsApps'))

  if (preferred === 'auto' || preferred === 'wt') {
    for (const dir of dirs) {
      const wt = path.win32.join(dir, 'wt.exe')
      if (isExecutableFile(wt, true)) return { name: 'wt', bin: wt }
    }
    if (preferred === 'wt') return { name: 'wt', bin: 'wt.exe' }
  }

  const systemRoot = envValue(env, 'SystemRoot', true) || 'C:\\Windows'
  if (preferred === 'powershell') {
    return {
      name: 'powershell',
      bin: path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    }
  }
  return {
    name: 'cmd',
    bin: envValue(env, 'ComSpec', true) || path.win32.join(systemRoot, 'System32', 'cmd.exe')
  }
}

export function buildTerminalLaunchSpec(options: {
  platform: NodeJS.Platform
  claudeBin: string
  claudeArgs: string[]
  cwd: string
  terminalApp?: ClaudeTerminalApp
  env?: Record<string, string | undefined>
  hasItermApp?: boolean
}): TerminalLaunchSpec {
  const preferred = options.terminalApp ?? 'auto'
  const env = options.env ?? process.env

  if (options.platform === 'darwin') {
    const itermExists =
      options.hasItermApp ??
      (fs.existsSync('/Applications/iTerm.app') || fs.existsSync(path.join(os.homedir(), 'Applications', 'iTerm.app')))
    const useIterm = preferred === 'iterm' || (preferred === 'auto' && itermExists)
    const shellLine = `cd ${posixShellQuote(options.cwd)} && ${[options.claudeBin, ...options.claudeArgs]
      .map(posixShellQuote)
      .join(' ')}`

    // Pass the command strictly via AppleScript `on run argv` to eliminate script injection.
    const script = useIterm
      ? [
          'on run argv',
          '  set cmd to item 1 of argv',
          '  tell application "iTerm"',
          '    activate',
          '    create window with default profile command cmd',
          '  end tell',
          'end run'
        ].join('\n')
      : [
          'on run argv',
          '  set cmd to item 1 of argv',
          '  tell application "Terminal"',
          '    activate',
          '    do script cmd',
          '  end tell',
          'end run'
        ].join('\n')

    return {
      terminalApp: useIterm ? 'iterm' : 'terminal',
      command: '/usr/bin/osascript',
      args: ['-e', script, '--', shellLine],
      cwd: options.cwd
    }
  }

  if (options.platform === 'win32') {
    const found = findWindowsTerminal(preferred, env)
    if (found.name === 'wt') {
      return {
        terminalApp: 'wt',
        command: found.bin,
        args: ['-d', options.cwd, options.claudeBin, ...options.claudeArgs],
        cwd: options.cwd
      }
    }
    if (found.name === 'powershell') {
      return {
        terminalApp: 'powershell',
        command: found.bin,
        args: ['-NoExit', '-NoProfile', '-Command', '& $args[0] $args[1..($args.Length-1)]', options.claudeBin, ...options.claudeArgs],
        cwd: options.cwd
      }
    }
    return {
      terminalApp: 'cmd',
      command: found.bin,
      args: ['/k', options.claudeBin, ...options.claudeArgs],
      cwd: options.cwd
    }
  }

  const linuxTerm = findLinuxTerminal(preferred, env)
  if (!linuxTerm) {
    throw createCodedError(
      'terminal_not_found',
      'No supported Linux terminal emulator found (tried kitty, alacritty, gnome-terminal, konsole, xfce4-terminal, xterm).'
    )
  }

  switch (linuxTerm.name) {
    case 'gnome-terminal':
      return {
        terminalApp: linuxTerm.name,
        command: linuxTerm.bin,
        args: ['--working-directory', options.cwd, '--', options.claudeBin, ...options.claudeArgs],
        cwd: options.cwd
      }
    case 'kitty':
      return {
        terminalApp: linuxTerm.name,
        command: linuxTerm.bin,
        args: ['--directory', options.cwd, options.claudeBin, ...options.claudeArgs],
        cwd: options.cwd
      }
    case 'alacritty':
      return {
        terminalApp: linuxTerm.name,
        command: linuxTerm.bin,
        args: ['--working-directory', options.cwd, '-e', options.claudeBin, ...options.claudeArgs],
        cwd: options.cwd
      }
    case 'konsole':
      return {
        terminalApp: linuxTerm.name,
        command: linuxTerm.bin,
        args: ['--workdir', options.cwd, '-e', options.claudeBin, ...options.claudeArgs],
        cwd: options.cwd
      }
    case 'xfce4-terminal':
      return {
        terminalApp: linuxTerm.name,
        command: linuxTerm.bin,
        args: ['--working-directory', options.cwd, '-x', options.claudeBin, ...options.claudeArgs],
        cwd: options.cwd
      }
    default:
      return {
        terminalApp: linuxTerm.name,
        command: linuxTerm.bin,
        args: ['-e', options.claudeBin, ...options.claudeArgs],
        cwd: options.cwd
      }
  }
}

export interface ParsedClaudeOutput {
  text: string
  sessionId: string | null
  isError: boolean
  repliedViaMcp: boolean
}

function detectPodpostReplyToolUse(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false
  const stack: unknown[] = [payload]
  const seen = new Set<unknown>()
  while (stack.length) {
    const node = stack.pop()
    if (!node || typeof node !== 'object' || seen.has(node)) continue
    seen.add(node)
    if (Array.isArray(node)) {
      for (const item of node) stack.push(item)
      continue
    }
    const obj = node as Record<string, unknown>
    const name = typeof obj.name === 'string' ? obj.name : typeof obj.tool_name === 'string' ? obj.tool_name : ''
    if (name === 'podpost_reply' || name.endsWith('__podpost_reply')) {
      if (obj.is_error !== true && obj.ok !== false) return true
    }
    for (const value of Object.values(obj)) {
      if (value && typeof value === 'object') stack.push(value)
    }
  }
  return false
}

export function parseClaudeJsonOutput(stdout: string): ParsedClaudeOutput {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return { text: '', sessionId: null, isError: false, repliedViaMcp: false }
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rawSid = typeof parsed.session_id === 'string' ? parsed.session_id : typeof parsed.sessionId === 'string' ? parsed.sessionId : null
      const sessionId = rawSid && isValidSessionId(rawSid) ? rawSid : null
      const text =
        typeof parsed.result === 'string'
          ? parsed.result.trim()
          : typeof parsed.text === 'string'
            ? parsed.text.trim()
            : ''
      const isError = parsed.is_error === true
      const repliedViaMcp = parsed.replied_via_mcp === true || detectPodpostReplyToolUse(parsed)
      return { text, sessionId, isError, repliedViaMcp }
    }
  } catch {
    // Plain text fallback.
  }
  return { text: trimmed, sessionId: null, isError: false, repliedViaMcp: false }
}

function defaultRunProcess(opts: ClaudeProcessRunOptions): Promise<ClaudeProcessRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      const killTimer = setTimeout(() => child.kill('SIGKILL'), 2000)
      if (typeof killTimer.unref === 'function') killTimer.unref()
    }, opts.timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', chunk => { stdout += chunk })
    child.stderr?.on('data', chunk => { stderr += chunk })

    child.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })

    child.on('close', (exitCode, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ exitCode, signal: signal ? String(signal) : null, stdout, stderr, timedOut })
    })

    if (opts.stdinText !== undefined) {
      child.stdin?.end(opts.stdinText, 'utf8')
    } else {
      child.stdin?.end()
    }
  })
}

function defaultSpawnDetached(opts: ClaudeSpawnDetachedOptions): Promise<{ pid?: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve({ pid: child.pid })
    })
  })
}

function createDefaultReplyClient(): ClaudeReplyClient {
  return {
    async reply(input) {
      const { loadConfig } = requireFromHere('../../agent/lib/config.js') as {
        loadConfig: () => Record<string, unknown>
      }
      const { createActions } = requireFromHere('../../agent/lib/actions.js') as {
        createActions: (cfg: Record<string, unknown>) => {
          reply: (args: Record<string, unknown>) => Promise<{ messageId?: string; handled?: unknown; status?: unknown }>
        }
      }
      const actions = createActions(loadConfig())
      return actions.reply({
        id: input.id,
        roomId: input.roomId,
        text: input.text,
        files: input.files,
        noStatus: input.noStatus
      })
    }
  }
}

function createDefaultRoomReplyClient(): ClaudeRoomReplyClient {
  return {
    async sendRoomReply(input) {
      const { loadConfig } = requireFromHere('../../agent/lib/config.js') as {
        loadConfig: () => Record<string, unknown>
      }
      const { createActions } = requireFromHere('../../agent/lib/actions.js') as {
        createActions: (cfg: Record<string, unknown>) => {
          send: (args: Record<string, unknown>) => Promise<{ messageId?: string }>
        }
      }
      const actions = createActions(loadConfig())
      return actions.send({
        roomId: input.roomId,
        kind: 'info',
        title: `Re: @${input.botName}`,
        content: input.text,
        tags: ['agent-result']
      })
    }
  }
}

export class ClaudeCodeAdapter {
  readonly hostId = 'claude-code' as const
  readonly displayName = 'Claude Code' as const

  private readonly platform: NodeJS.Platform
  private readonly homeDir: string
  private readonly claudeConfigDir?: string
  private readonly env: Record<string, string | undefined>
  private readonly cliPath?: string
  private readonly extraWorkspaces: string[]
  private readonly defaultPluginDir?: string
  private readonly defaultMcpConfig?: string
  private readonly replyClient: ClaudeReplyClient
  private readonly roomReplyClient: ClaudeRoomReplyClient
  private readonly runProcess: (opts: ClaudeProcessRunOptions) => Promise<ClaudeProcessRunResult>
  private readonly spawnDetached: (opts: ClaudeSpawnDetachedOptions) => Promise<{ pid?: number }>
  private readonly probeVersion?: boolean

  constructor(options: ClaudeAdapterOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.homeDir = options.homeDir ?? os.homedir()
    this.claudeConfigDir = options.claudeConfigDir
    this.env = options.env ?? process.env
    this.cliPath = options.cliPath
    this.extraWorkspaces = options.extraWorkspaces ?? []
    this.defaultPluginDir = options.defaultPluginDir
    this.defaultMcpConfig = options.defaultMcpConfig
    this.replyClient = options.replyClient ?? createDefaultReplyClient()
    this.roomReplyClient = options.roomReplyClient ?? createDefaultRoomReplyClient()
    this.runProcess = options.runProcess ?? defaultRunProcess
    this.spawnDetached = options.spawnDetached ?? defaultSpawnDetached
    this.probeVersion = options.probeVersion
  }

  detectCli(probeVersion = this.probeVersion): ClaudeCliInfo {
    return detectClaudeCli({
      platform: this.platform,
      homeDir: this.homeDir,
      env: this.env,
      cliPath: this.cliPath,
      probeVersion
    })
  }

  discoverTargets(options: DiscoverTargetsOptions = {}): ClaudeDiscoveryResult {
    return discoverClaudeTargets(
      {
        platform: this.platform,
        homeDir: this.homeDir,
        claudeConfigDir: this.claudeConfigDir,
        env: this.env,
        cliPath: this.cliPath,
        extraWorkspaces: this.extraWorkspaces,
        probeVersion: this.probeVersion
      },
      options
    )
  }

  private requireCliExecutable(): string {
    const cli = this.detectCli(false)
    if (!cli.available || !cli.executablePath) {
      throw createCodedError('cli_not_found', cli.reason || 'Claude Code CLI is not installed or not on PATH.')
    }
    return cli.executablePath
  }

  async handoff(request: ClaudeCardHandoffRequest): Promise<ClaudeHandoffResult> {
    const startedAt = Date.now()
    const mode: ClaudeHandoffMode = request.mode ?? 'process'
    const executionMode: ClaudeExecutionMode = request.executionMode ?? 'background'
    const autoReply = request.autoReply ?? (mode === 'process')
    const cwd = assertValidWorkingDir(request.cwd, this.platform === 'win32' ? path.win32 : path.posix)
    const sessionId = request.sessionId !== undefined ? assertValidSessionId(request.sessionId) : undefined
    const claudeBin = this.requireCliExecutable()
    const prompt = buildCardHandoffPrompt(request)
    const pluginDir = request.pluginDir ?? this.defaultPluginDir
    const mcpConfig = request.mcpConfig ?? this.defaultMcpConfig

    if (executionMode === 'interactive') {
      const claudeArgs = buildClaudeInteractiveArgs({
        sessionId,
        model: request.model,
        permissionMode: request.permissionMode,
        allowedTools: request.allowedTools,
        pluginDir,
        mcpConfig,
        prompt
      })
      const spec = buildTerminalLaunchSpec({
        platform: this.platform,
        claudeBin,
        claudeArgs,
        cwd,
        terminalApp: request.terminalApp,
        env: this.env
      })
      const launched = await this.spawnDetached({
        command: spec.command,
        args: spec.args,
        cwd: spec.cwd,
        env: sanitizeEnv(this.env)
      })
      return {
        ok: true,
        mode,
        executionMode,
        cwd,
        sessionId: sessionId ?? null,
        resumed: Boolean(sessionId),
        output: '',
        replyStatus: 'skipped',
        terminalApp: spec.terminalApp,
        argv: [spec.command, ...spec.args],
        pid: launched.pid,
        durationMs: Date.now() - startedAt
      }
    }

    const claudeArgs = buildClaudePrintArgs({
      sessionId,
      model: request.model,
      permissionMode: request.permissionMode,
      allowedTools: request.allowedTools,
      pluginDir,
      mcpConfig,
      outputFormat: 'json'
    })
    const execSpec = resolveExecutableInvocation(claudeBin, claudeArgs, this.platform, this.env)
    const runResult = await this.runProcess({
      command: execSpec.command,
      args: execSpec.args,
      cwd,
      env: sanitizeEnv(this.env),
      stdinText: prompt,
      timeoutMs: request.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS
    })

    const parsed = parseClaudeJsonOutput(runResult.stdout)
    const resolvedSessionId = parsed.sessionId ?? sessionId ?? null
    const succeeded = !runResult.timedOut && runResult.exitCode === 0 && !parsed.isError

    if (!succeeded) {
      const reason = runResult.timedOut
        ? `Claude Code timed out after ${request.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS}ms`
        : parsed.isError && parsed.text
          ? parsed.text
          : runResult.stderr.trim() || `Claude Code exited with code ${String(runResult.exitCode)}`
      return {
        ok: false,
        mode,
        executionMode,
        cwd,
        sessionId: resolvedSessionId,
        resumed: Boolean(sessionId),
        output: parsed.text,
        replyStatus: 'skipped',
        argv: [execSpec.command, ...execSpec.args],
        exitCode: runResult.exitCode,
        stderr: runResult.stderr,
        error: reason,
        durationMs: Date.now() - startedAt
      }
    }

    let replyStatus: ClaudeHandoffResult['replyStatus'] = 'skipped'
    let replyMessageId: string | undefined
    let replyError: string | undefined

    if (autoReply && mode !== 'context') {
      let alreadyReplied = parsed.repliedViaMcp
      if (!alreadyReplied && typeof this.replyClient.hasReplied === 'function') {
        try {
          alreadyReplied = await this.replyClient.hasReplied(request.cardId, request.roomId)
        } catch {
          alreadyReplied = false
        }
      }

      if (alreadyReplied) {
        replyStatus = 'replied_by_agent'
      } else if (parsed.text) {
        try {
          const posted = await this.replyClient.reply({
            id: request.cardId,
            roomId: request.roomId,
            text: parsed.text
          })
          replyStatus = 'replied_by_host'
          replyMessageId = posted?.messageId
        } catch (error) {
          replyStatus = 'failed'
          replyError = error instanceof Error ? error.message : String(error)
        }
      } else {
        replyStatus = 'failed'
        replyError = 'Claude Code returned empty output; skipped Re: card reply.'
      }
    }

    return {
      ok: true,
      mode,
      executionMode,
      cwd,
      sessionId: resolvedSessionId,
      resumed: Boolean(sessionId),
      output: parsed.text,
      replyStatus,
      replyMessageId,
      replyError,
      argv: [execSpec.command, ...execSpec.args],
      exitCode: runResult.exitCode,
      stderr: runResult.stderr,
      durationMs: Date.now() - startedAt
    }
  }

  async runBotTrigger(bot: ClaudeBotConfig, trigger: ClaudeBotTriggerRequest): Promise<ClaudeBotTriggerResult> {
    const startedAt = Date.now()
    const cwd = assertValidWorkingDir(bot.cwd, this.platform === 'win32' ? path.win32 : path.posix)
    const claudeBin = this.requireCliExecutable()
    const prompt = buildBotTriggerPrompt(bot, trigger)
    const claudeArgs = buildClaudePrintArgs({
      model: bot.model,
      permissionMode: bot.permissionMode,
      allowedTools: bot.allowedTools,
      pluginDir: bot.pluginDir ?? this.defaultPluginDir,
      mcpConfig: bot.mcpConfig ?? this.defaultMcpConfig,
      appendSystemPrompt: bot.systemPrompt,
      outputFormat: 'json'
    })
    const execSpec = resolveExecutableInvocation(claudeBin, claudeArgs, this.platform, this.env)

    const runResult = await this.runProcess({
      command: execSpec.command,
      args: execSpec.args,
      cwd,
      env: sanitizeEnv(this.env),
      stdinText: prompt,
      timeoutMs: bot.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS
    })

    const parsed = parseClaudeJsonOutput(runResult.stdout)
    const succeeded = !runResult.timedOut && runResult.exitCode === 0 && !parsed.isError

    if (!succeeded) {
      const error = runResult.timedOut
        ? `Bot @${bot.botName} timed out after ${bot.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS}ms`
        : parsed.isError && parsed.text
          ? parsed.text
          : runResult.stderr.trim() || `Claude Code exited with code ${String(runResult.exitCode)}`
      return {
        ok: false,
        botId: bot.botId,
        botName: bot.botName,
        roomId: trigger.roomId,
        replyToMessageId: trigger.messageId,
        sessionId: parsed.sessionId,
        output: parsed.text,
        delivered: false,
        error,
        durationMs: Date.now() - startedAt
      }
    }

    if (!parsed.text) {
      return {
        ok: false,
        botId: bot.botId,
        botName: bot.botName,
        roomId: trigger.roomId,
        replyToMessageId: trigger.messageId,
        sessionId: parsed.sessionId,
        output: '',
        delivered: false,
        error: `Bot @${bot.botName} produced empty output`,
        durationMs: Date.now() - startedAt
      }
    }

    try {
      const sent = await this.roomReplyClient.sendRoomReply({
        roomId: trigger.roomId,
        replyToMessageId: trigger.messageId,
        botId: bot.botId,
        botName: bot.botName,
        text: parsed.text
      })
      return {
        ok: true,
        botId: bot.botId,
        botName: bot.botName,
        roomId: trigger.roomId,
        replyToMessageId: trigger.messageId,
        sessionId: parsed.sessionId,
        output: parsed.text,
        delivered: true,
        replyMessageId: sent?.messageId,
        durationMs: Date.now() - startedAt
      }
    } catch (error) {
      return {
        ok: false,
        botId: bot.botId,
        botName: bot.botName,
        roomId: trigger.roomId,
        replyToMessageId: trigger.messageId,
        sessionId: parsed.sessionId,
        output: parsed.text,
        delivered: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startedAt
      }
    }
  }
}
