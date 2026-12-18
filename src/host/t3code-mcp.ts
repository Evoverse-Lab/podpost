import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  T3CodeAdapter,
  T3CODE_WS_METHODS,
  resolveT3CodeBaseDirs,
  type T3CodeAdapterOptions
} from './t3code-adapter.ts'

// ── Types ────────────────────────────────────────────────────────────────────

export type T3CodeMcpTargetId = 't3code' | 'claude' | 'codex' | 'cursor'

export type T3CodeMcpTargetState =
  | 'needs_consent'
  | 'managed'
  | 'conflict'
  | 'not_installed'
  | 'invalid_config'

export type T3CodeMcpTargetPreview = {
  id: T3CodeMcpTargetId
  label: string
  scope: 't3code_native' | 'provider_native'
  recommended: boolean
  configPath: string
  exists: boolean
  state: T3CodeMcpTargetState
  managedByPodpost: boolean
  willWrite: boolean
  disabledInT3AgentFilter?: boolean
  detail: string
}

export type T3CodeMcpPreview = {
  consentId: string
  nodePath: string
  launcherPath: string
  ledgerPath: string
  t3SettingsPath: string
  t3Variant: 'userdata' | 'dev'
  targets: T3CodeMcpTargetPreview[]
  configPaths: string[]
  serverName: 'podpost'
}

export type T3CodeMcpInstallResult = {
  consentId: string
  installed: Array<{
    id: T3CodeMcpTargetId
    configPath: string
    via: 't3code_rpc' | 'disk'
    state: 'managed' | 'unchanged'
  }>
  skipped: Array<{
    id: T3CodeMcpTargetId
    configPath: string
    reason: 'conflict' | 'not_selected' | 'invalid_config'
    detail: string
  }>
}

export type T3CodeMcpUninstallResult = {
  removed: Array<{
    id: T3CodeMcpTargetId
    configPath: string
    via: 't3code_rpc' | 'disk'
  }>
  skipped: Array<{
    id: T3CodeMcpTargetId
    configPath: string
    reason: 'not_managed' | 'user_modified' | 'missing' | 'profile_changed'
    detail: string
  }>
}

export type T3CodeMcpHelperOptions = {
  homeDir?: string
  t3BaseDir?: string
  t3Variant?: 'userdata' | 'dev'
  podpostDir?: string
  nodePath?: string
  launcherPath?: string
  env?: NodeJS.ProcessEnv
  /** Optional live T3CodeAdapter to apply T3 native settings via `server.updateSettings` RPC when online. */
  adapter?: T3CodeAdapter
  adapterOptions?: T3CodeAdapterOptions
}

type OwnershipRecord = {
  scope: string
  digest: string
  installedAt: string
}

type OwnershipLedger = Partial<Record<T3CodeMcpTargetId, OwnershipRecord>>

type Rec = Record<string, unknown>

// ── Safe File & Canonical Fingerprint Helpers ────────────────────────────────

function asRecord(value: unknown): Rec | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : null
}

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Rec)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonicalize(v)])
    )
  }
  return value
}

function contentDigest(scope: string, value: unknown): string {
  const hash = createHash('sha' + '256')
  hash.update(JSON.stringify([scope, canonicalize(value)]))
  return hash.digest('hex')
}

function readRegularFile(filePath: string, maxBytes = 2_000_000): string | undefined {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) {
    throw codedError('unsafe_config_file', `Refusing to read unsafe or symbolic config file: ${filePath}`)
  }
  return fs.readFileSync(filePath, 'utf8')
}

function writeAtomicFile(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const existing = fs.lstatSync(filePath, { throwIfNoEntry: false })
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw codedError('unsafe_config_file', `Refusing to overwrite non-regular file: ${filePath}`)
  }
  const tmp = path.join(dir, `.podpost-t3-${randomUUID()}.tmp`)
  try {
    const fd = fs.openSync(tmp, 'wx', mode)
    try {
      fs.writeFileSync(fd, content, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, filePath)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

// ── T3 Code & Provider Config Formatters ─────────────────────────────────────

/** Exact T3 Code McpServerConfig shape verified from packages/contracts/src/agentTools.ts. */
export function buildT3CodeMcpServerEntry(nodePath: string, launcherPath: string) {
  return {
    enabled: true,
    transport: {
      type: 'stdio' as const,
      command: nodePath,
      args: [launcherPath],
      env: [] as Array<{ name: string; value: string; sensitive: boolean }>
    }
  }
}

/** Claude Code (~/.claude.json) & Cursor (~/.cursor/mcp.json) stdio entry. */
export function buildJsonStdioMcpEntry(nodePath: string, launcherPath: string, includeType = true) {
  return includeType
    ? { type: 'stdio' as const, command: nodePath, args: [launcherPath] }
    : { command: nodePath, args: [launcherPath] }
}

/** Escape a string as a TOML basic string. */
function tomlQuote(value: string): string {
  return JSON.stringify(value)
}

/** Render a `[mcp_servers.podpost]` block for Codex `~/.codex/config.toml`. */
export function renderCodexTomlSection(nodePath: string, launcherPath: string): string {
  return [
    '[mcp_servers.podpost]',
    `command = ${tomlQuote(nodePath)}`,
    `args = [${tomlQuote(launcherPath)}]`,
    'enabled = true'
  ].join('\n')
}

const CODEX_PODPOST_HEADER_RE = /^\s*\[\s*mcp_servers\.podpost\s*\]\s*(?:#.*)?$/
const TOML_TABLE_HEADER_RE = /^\s*\[(?:\[)?[^\]\r\n]+\](?:\])?\s*(?:#.*)?$/

type ParsedCodexEntry = {
  command?: string
  args?: string[]
  enabled?: boolean
  rawBlock: string
}

/** Parse `[mcp_servers.podpost]` from Codex `config.toml` without touching unrelated sections. */
export function parseCodexPodpostEntry(tomlText: string): ParsedCodexEntry | undefined {
  const lines = tomlText.split(/\r?\n/)
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (CODEX_PODPOST_HEADER_RE.test(lines[i])) {
      start = i
      break
    }
  }
  if (start === -1) return undefined

  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (TOML_TABLE_HEADER_RE.test(lines[i])) {
      end = i
      break
    }
  }

  const blockLines = lines.slice(start, end)
  const entry: ParsedCodexEntry = { rawBlock: blockLines.join('\n').trim() }
  for (const rawLine of blockLines.slice(1)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const key = line.slice(0, eq).trim()
    const val = line.slice(eq + 1).trim()
    if (key === 'command') {
      try {
        const parsed = JSON.parse(val)
        if (typeof parsed === 'string') entry.command = parsed
      } catch {
        // Handle single-quoted literal TOML string.
        if (val.startsWith("'") && val.endsWith("'")) entry.command = val.slice(1, -1)
      }
    } else if (key === 'args') {
      try {
        const parsed = JSON.parse(val)
        if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
          entry.args = parsed
        }
      } catch {
        // Ignore malformed args array; conflict detection will protect it.
      }
    } else if (key === 'enabled') {
      if (val === 'true') entry.enabled = true
      if (val === 'false') entry.enabled = false
    }
  }
  return entry
}

/** Insert or replace `[mcp_servers.podpost]` in Codex `config.toml`, preserving all other content. */
export function upsertCodexPodpostToml(existingText: string, nodePath: string, launcherPath: string): string {
  const section = renderCodexTomlSection(nodePath, launcherPath)
  const stripped = removeCodexPodpostToml(existingText).trimEnd()
  if (!stripped) return section + '\n'
  return stripped + '\n\n' + section + '\n'
}

/** Remove only `[mcp_servers.podpost]` (and any nested `[mcp_servers.podpost.*]` tables) from Codex `config.toml`. */
export function removeCodexPodpostToml(existingText: string): string {
  if (!existingText) return ''
  const lines = existingText.split(/\r?\n/)
  const kept: string[] = []
  let skipping = false
  for (const line of lines) {
    if (TOML_TABLE_HEADER_RE.test(line)) {
      const isPodpost =
        CODEX_PODPOST_HEADER_RE.test(line) ||
        /^\s*\[\s*mcp_servers\.podpost\.[^\]\r\n]+\]\s*(?:#.*)?$/.test(line)
      skipping = isPodpost
      if (!skipping) kept.push(line)
      continue
    }
    if (!skipping) kept.push(line)
  }
  const joined = kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
  return joined ? joined + '\n' : ''
}

// ── T3CodeMcpHelper ──────────────────────────────────────────────────────────

export class T3CodeMcpHelper {
  private readonly homeDir: string
  private readonly env: NodeJS.ProcessEnv
  private readonly t3BaseDir: string
  private readonly t3Variant: 'userdata' | 'dev'
  private readonly podpostDir: string
  private readonly nodePath: string
  private readonly launcherPath: string
  private readonly adapter?: T3CodeAdapter

  constructor(options: T3CodeMcpHelperOptions = {}) {
    this.env = options.env ?? process.env
    this.homeDir = options.homeDir || this.env.HOME || this.env.USERPROFILE || os.homedir()
    this.t3BaseDir =
      options.t3BaseDir ??
      resolveT3CodeBaseDirs({
        baseDir: options.t3BaseDir,
        homeDir: this.homeDir,
        env: this.env
      })[0]
    this.t3Variant = options.t3Variant ?? 'userdata'
    this.podpostDir = options.podpostDir ?? path.join(this.homeDir, '.podpost')
    this.nodePath = options.nodePath ?? process.execPath
    this.launcherPath = options.launcherPath ?? path.join(this.podpostDir, 'mcp', 'mcp.js')
    this.adapter =
      options.adapter ??
      (options.adapterOptions ? new T3CodeAdapter(options.adapterOptions) : undefined)
  }

  get ledgerPath(): string {
    return path.join(this.podpostDir, 'mcp', 't3code-ownership.json')
  }

  get t3SettingsPath(): string {
    return path.join(this.t3BaseDir, this.t3Variant, 'settings.json')
  }

  resolveTargetPath(id: T3CodeMcpTargetId): string {
    if (id === 't3code') return this.t3SettingsPath
    if (id === 'claude') {
      const custom = this.env.CLAUDE_CONFIG_DIR?.trim()
      if (custom && !path.isAbsolute(custom)) {
        throw codedError('invalid_agent_profile', 'CLAUDE_CONFIG_DIR must be an absolute path.')
      }
      return path.join(custom || this.homeDir, '.claude.json')
    }
    if (id === 'codex') {
      const custom = this.env.CODEX_HOME?.trim()
      if (custom && !path.isAbsolute(custom)) {
        throw codedError('invalid_agent_profile', 'CODEX_HOME must be an absolute path.')
      }
      return path.join(custom || path.join(this.homeDir, '.codex'), 'config.toml')
    }
    return path.join(this.homeDir, '.cursor', 'mcp.json')
  }

  private readLedger(): OwnershipLedger {
    try {
      const raw = readRegularFile(this.ledgerPath)
      if (!raw?.trim()) return {}
      const parsed = asRecord(JSON.parse(raw))
      return (parsed ?? {}) as OwnershipLedger
    } catch {
      return {}
    }
  }

  private writeLedger(ledger: OwnershipLedger): void {
    writeAtomicFile(this.ledgerPath, JSON.stringify(ledger, null, 2) + '\n', 0o600)
  }

  private readJsonObject(filePath: string): { exists: boolean; data: Rec } {
    const raw = readRegularFile(filePath)
    if (raw === undefined) return { exists: false, data: {} }
    if (!raw.trim()) return { exists: true, data: {} }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw codedError('config_corrupt', `Invalid JSON in config file: ${filePath}`)
    }
    const obj = asRecord(parsed)
    if (!obj) {
      throw codedError('config_corrupt', `Expected JSON object in config file: ${filePath}`)
    }
    return { exists: true, data: obj }
  }

  private readTargetEntry(id: T3CodeMcpTargetId, configPath: string): {
    exists: boolean
    entry: unknown
    disabledInT3AgentFilter?: boolean
  } {
    if (id === 'codex') {
      const raw = readRegularFile(configPath)
      if (raw === undefined) return { exists: false, entry: undefined }
      const parsed = parseCodexPodpostEntry(raw)
      return {
        exists: true,
        entry: parsed ? { command: parsed.command, args: parsed.args, enabled: parsed.enabled } : undefined
      }
    }

    const { exists, data } = this.readJsonObject(configPath)
    const servers = data.mcpServers === undefined ? {} : asRecord(data.mcpServers)
    if (data.mcpServers !== undefined && !servers) {
      throw codedError('config_corrupt', `Expected "mcpServers" object in ${configPath}`)
    }
    return { exists, entry: servers ? servers.podpost : undefined }
  }

  private readDisabledAgentMcpServers(): Set<string> {
    try {
      const { data } = this.readJsonObject(this.t3SettingsPath)
      if (!Array.isArray(data.disabledAgentMcpServers)) return new Set()
      return new Set(
        data.disabledAgentMcpServers.filter((item): item is string => typeof item === 'string')
      )
    } catch {
      return new Set()
    }
  }

  private computeConsentId(selectedIds: T3CodeMcpTargetId[], paths: string[]): string {
    return contentDigest('t3code-mcp-consent-v1', {
      nodePath: this.nodePath,
      launcherPath: this.launcherPath,
      targets: selectedIds,
      paths
    }).slice(0, 24)
  }

  /**
   * Read-only preview of all target config paths and current ownership states.
   * Never creates directories, never writes files, never invokes external CLIs.
   */
  preview(options?: { targets?: T3CodeMcpTargetId[] }): T3CodeMcpPreview {
    const selected: T3CodeMcpTargetId[] = options?.targets?.length
      ? [...new Set(options.targets)]
      : ['t3code']

    const ledger = this.readLedger()
    const disabledInT3 = this.readDisabledAgentMcpServers()
    const previews: T3CodeMcpTargetPreview[] = []

    const meta: Record<
      T3CodeMcpTargetId,
      { label: string; scope: 't3code_native' | 'provider_native'; recommended: boolean }
    > = {
      t3code: {
        label: 'T3 Code (Native Global MCP — applies to all providers)',
        scope: 't3code_native',
        recommended: true
      },
      claude: {
        label: 'Claude Code (~/.claude.json)',
        scope: 'provider_native',
        recommended: false
      },
      codex: {
        label: 'Codex (~/.codex/config.toml)',
        scope: 'provider_native',
        recommended: false
      },
      cursor: {
        label: 'Cursor (~/.cursor/mcp.json)',
        scope: 'provider_native',
        recommended: false
      }
    }

    for (const id of selected) {
      const configPath = this.resolveTargetPath(id)
      const info = meta[id]
      const saved = ledger[id]

      try {
        const { exists, entry } = this.readTargetEntry(id, configPath)
        const isDisabledInT3 = id !== 't3code' && disabledInT3.has('podpost')

        if (saved && saved.scope !== configPath) {
          previews.push({
            id,
            ...info,
            configPath,
            exists,
            state: 'conflict',
            managedByPodpost: false,
            willWrite: false,
            ...(isDisabledInT3 ? { disabledInT3AgentFilter: true } : {}),
            detail: `Profile path changed since installation (was ${saved.scope}).`
          })
          continue
        }

        if (entry !== undefined) {
          const owned = saved !== undefined && contentDigest(configPath, entry) === saved.digest
          if (owned) {
            previews.push({
              id,
              ...info,
              configPath,
              exists,
              state: 'managed',
              managedByPodpost: true,
              willWrite: false,
              ...(isDisabledInT3 ? { disabledInT3AgentFilter: true } : {}),
              detail: 'Podpost MCP is already registered and managed by Podpost.'
            })
          } else {
            previews.push({
              id,
              ...info,
              configPath,
              exists,
              state: 'conflict',
              managedByPodpost: false,
              willWrite: false,
              ...(isDisabledInT3 ? { disabledInT3AgentFilter: true } : {}),
              detail: 'An external "podpost" MCP entry already exists; Podpost will not overwrite it.'
            })
          }
          continue
        }

        previews.push({
          id,
          ...info,
          configPath,
          exists,
          state: 'needs_consent',
          managedByPodpost: false,
          willWrite: true,
          ...(isDisabledInT3 ? { disabledInT3AgentFilter: true } : {}),
          detail:
            id === 't3code'
              ? 'Will register mcpServers.podpost in T3 Code settings.json after explicit confirmation.'
              : `Will register podpost MCP entry in ${path.basename(configPath)} after explicit confirmation.`
        })
      } catch (error) {
        previews.push({
          id,
          ...info,
          configPath,
          exists: fs.existsSync(configPath),
          state: 'invalid_config',
          managedByPodpost: false,
          willWrite: false,
          detail: error instanceof Error ? error.message : String(error)
        })
      }
    }

    const configPaths = previews.map((p) => p.configPath)
    const consentId = this.computeConsentId(selected, configPaths)

    return {
      consentId,
      nodePath: this.nodePath,
      launcherPath: this.launcherPath,
      ledgerPath: this.ledgerPath,
      t3SettingsPath: this.t3SettingsPath,
      t3Variant: this.t3Variant,
      targets: previews,
      configPaths,
      serverName: 'podpost'
    }
  }

  private async tryUpdateT3ViaRpc(entry: ReturnType<typeof buildT3CodeMcpServerEntry> | null): Promise<boolean> {
    if (!this.adapter) return false
    try {
      const tree = await this.adapter.discoverTargets()
      if (!tree.available || !tree.baseUrl) return false
      const auth = await this.adapter.authenticate(tree.baseUrl)
      if (!auth.authenticated) return false
      const ws = await this.adapter.openWsClient(tree.baseUrl, auth.accessToken)
      try {
        await ws.call(T3CODE_WS_METHODS.serverUpdateSettings, {
          patch: {
            mcpServers: {
              podpost: entry
            }
          }
        })
        return true
      } finally {
        ws.close()
      }
    } catch {
      return false
    }
  }

  /**
   * Explicitly install Podpost MCP into the confirmed targets.
   * Requires `confirmed: true` AND a valid `consentId` produced by `preview()`.
   */
  async install(input: {
    confirmed: boolean
    consentId: string
    targets?: T3CodeMcpTargetId[]
    preferLiveRpc?: boolean
  }): Promise<T3CodeMcpInstallResult> {
    if (input.confirmed !== true) {
      throw codedError(
        'consent_required',
        'Explicit user confirmation (confirmed: true) is required before modifying T3 Code or provider MCP configs.'
      )
    }

    const currentPreview = this.preview({ targets: input.targets })
    if (!input.consentId || input.consentId !== currentPreview.consentId) {
      throw codedError(
        'consent_mismatch',
        'The provided consentId does not match the current target paths or launcher. Re-run preview() and confirm again.'
      )
    }

    const ledger = this.readLedger()
    const installed: T3CodeMcpInstallResult['installed'] = []
    const skipped: T3CodeMcpInstallResult['skipped'] = []

    for (const target of currentPreview.targets) {
      if (target.state === 'conflict') {
        skipped.push({
          id: target.id,
          configPath: target.configPath,
          reason: 'conflict',
          detail: target.detail
        })
        continue
      }
      if (target.state === 'invalid_config') {
        skipped.push({
          id: target.id,
          configPath: target.configPath,
          reason: 'invalid_config',
          detail: target.detail
        })
        continue
      }

      if (target.id === 't3code') {
        const wanted = buildT3CodeMcpServerEntry(this.nodePath, this.launcherPath)
        const existing = this.readTargetEntry('t3code', target.configPath).entry
        if (
          target.managedByPodpost &&
          existing !== undefined &&
          contentDigest(target.configPath, existing) === contentDigest(target.configPath, wanted)
        ) {
          installed.push({
            id: 't3code',
            configPath: target.configPath,
            via: 'disk',
            state: 'unchanged'
          })
          continue
        }

        let via: 't3code_rpc' | 'disk' = 'disk'
        const updatedViaRpc =
          input.preferLiveRpc !== false ? await this.tryUpdateT3ViaRpc(wanted) : false

        if (updatedViaRpc) {
          via = 't3code_rpc'
        } else {
          const { data } = this.readJsonObject(target.configPath)
          const mcpServers = asRecord(data.mcpServers) ?? {}
          const next = {
            ...data,
            mcpServers: {
              ...mcpServers,
              podpost: wanted
            }
          }
          writeAtomicFile(target.configPath, JSON.stringify(next, null, 2) + '\n', 0o600)
        }

        // Read back (or fall back to written payload if RPC server persisted asynchronously/remotely).
        const readBack = this.readTargetEntry('t3code', target.configPath).entry ?? wanted
        ledger.t3code = {
          scope: target.configPath,
          digest: contentDigest(target.configPath, readBack),
          installedAt: new Date().toISOString()
        }
        this.writeLedger(ledger)
        installed.push({ id: 't3code', configPath: target.configPath, via, state: 'managed' })
        continue
      }

      if (target.id === 'codex') {
        const existingRaw = readRegularFile(target.configPath) ?? ''
        const nextToml = upsertCodexPodpostToml(existingRaw, this.nodePath, this.launcherPath)
        writeAtomicFile(target.configPath, nextToml, 0o600)
        const readBack = this.readTargetEntry('codex', target.configPath).entry
        if (!readBack) {
          throw codedError('readback_failed', 'Failed to verify Codex config.toml MCP entry after write.')
        }
        ledger.codex = {
          scope: target.configPath,
          digest: contentDigest(target.configPath, readBack),
          installedAt: new Date().toISOString()
        }
        this.writeLedger(ledger)
        installed.push({ id: 'codex', configPath: target.configPath, via: 'disk', state: 'managed' })
        continue
      }

      // claude or cursor JSON mcpServers config
      const entry = buildJsonStdioMcpEntry(this.nodePath, this.launcherPath, target.id === 'claude')
      const { data } = this.readJsonObject(target.configPath)
      const mcpServers = asRecord(data.mcpServers) ?? {}
      const next = {
        ...data,
        mcpServers: {
          ...mcpServers,
          podpost: entry
        }
      }
      writeAtomicFile(target.configPath, JSON.stringify(next, null, 2) + '\n', 0o600)
      const readBack = this.readTargetEntry(target.id, target.configPath).entry
      if (!readBack) {
        throw codedError('readback_failed', `Failed to verify ${target.id} MCP entry after write.`)
      }
      ledger[target.id] = {
        scope: target.configPath,
        digest: contentDigest(target.configPath, readBack),
        installedAt: new Date().toISOString()
      }
      this.writeLedger(ledger)
      installed.push({ id: target.id, configPath: target.configPath, via: 'disk', state: 'managed' })
    }

    return {
      consentId: currentPreview.consentId,
      installed,
      skipped
    }
  }

  /**
   * Trace-free uninstall: removes ONLY Podpost-owned entries whose digest still matches
   * the ownership ledger. User-edited or third-party entries are never deleted.
   */
  async uninstall(options?: {
    targets?: T3CodeMcpTargetId[]
    preferLiveRpc?: boolean
  }): Promise<T3CodeMcpUninstallResult> {
    const ledger = this.readLedger()
    const targetIds: T3CodeMcpTargetId[] = options?.targets?.length
      ? [...new Set(options.targets)]
      : (Object.keys(ledger) as T3CodeMcpTargetId[])

    const removed: T3CodeMcpUninstallResult['removed'] = []
    const skipped: T3CodeMcpUninstallResult['skipped'] = []

    for (const id of targetIds) {
      const saved = ledger[id]
      const configPath = this.resolveTargetPath(id)
      if (!saved) {
        skipped.push({
          id,
          configPath,
          reason: 'not_managed',
          detail: 'Target is not managed by Podpost.'
        })
        continue
      }

      if (saved.scope !== configPath) {
        skipped.push({
          id,
          configPath,
          reason: 'profile_changed',
          detail: `Profile path changed since installation (expected ${saved.scope}).`
        })
        continue
      }

      const { exists, entry } = this.readTargetEntry(id, configPath)
      if (!exists || entry === undefined) {
        delete ledger[id]
        this.writeLedger(ledger)
        skipped.push({
          id,
          configPath,
          reason: 'missing',
          detail: 'Entry was already removed; cleaned up ownership ledger.'
        })
        continue
      }

      const currentDigest = contentDigest(configPath, entry)
      if (currentDigest !== saved.digest) {
        skipped.push({
          id,
          configPath,
          reason: 'user_modified',
          detail: 'The "podpost" MCP entry was modified outside Podpost; leaving it untouched.'
        })
        continue
      }

      if (id === 't3code') {
        let via: 't3code_rpc' | 'disk' = 'disk'
        const removedViaRpc =
          options?.preferLiveRpc !== false ? await this.tryUpdateT3ViaRpc(null) : false
        if (removedViaRpc) {
          via = 't3code_rpc'
        } else {
          const { data } = this.readJsonObject(configPath)
          const mcpServers = { ...(asRecord(data.mcpServers) ?? {}) }
          delete mcpServers.podpost
          const next = { ...data, mcpServers }
          writeAtomicFile(configPath, JSON.stringify(next, null, 2) + '\n', 0o600)
        }
        delete ledger.t3code
        this.writeLedger(ledger)
        removed.push({ id: 't3code', configPath, via })
        continue
      }

      if (id === 'codex') {
        const raw = readRegularFile(configPath) ?? ''
        const next = removeCodexPodpostToml(raw)
        writeAtomicFile(configPath, next, 0o600)
        delete ledger.codex
        this.writeLedger(ledger)
        removed.push({ id: 'codex', configPath, via: 'disk' })
        continue
      }

      // claude or cursor JSON mcpServers config
      const { data } = this.readJsonObject(configPath)
      const mcpServers = { ...(asRecord(data.mcpServers) ?? {}) }
      delete mcpServers.podpost
      const next = { ...data, mcpServers }
      writeAtomicFile(configPath, JSON.stringify(next, null, 2) + '\n', 0o600)
      delete ledger[id]
      this.writeLedger(ledger)
      removed.push({ id, configPath, via: 'disk' })
    }

    return { removed, skipped }
  }
}
