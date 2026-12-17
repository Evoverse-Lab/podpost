import { createRequire } from 'node:module'
import type { OrcaCli } from './orca-bridge'
import type { McpEntryStatus, OrcaInstalledAgent } from './protocol'
import { installer } from './mcp-installer'
import { codedError } from './util'

const loadBuiltin = createRequire(import.meta.url)
type Installer = typeof installer
type Row = Record<string, unknown>
type RunOrca = OrcaCli['run']

/** Also run over SSH. All config values stay inside the target's process. */
export function agentRuntime(load: typeof loadBuiltin, io: Installer, platform = process.platform) {
  const paths: typeof import('node:path') = load('node:path')
  const windows = platform === 'win32'
  const path = windows ? paths.win32 : paths.posix
  const fs: typeof import('node:fs') = load('node:fs')
  const { spawnSync }: typeof import('node:child_process') = load('node:child_process')
  const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
  const family = (id: string) => id === 'claude-agent-teams' ? 'claude' : id
  const supported = (id: string) => ['claude', 'codex', 'antigravity', 'kimi'].includes(family(id))
  const manual = (id: string) => {
    if (id === 'opencode' || id === 'opencode2') return '在有效 OpenCode 用户配置 opencode.json(c) 中添加本地 stdio 服务，按版本使用 mcp.podpost 或 mcp.servers.podpost。'
    if (id === 'openclaw') return '支持 outbound MCP 的 OpenClaw 可用 mcp add --command /绝对/node --arg /绝对/mcp.js。较旧版本需先升级。'
    return '在该 Agent 的 MCP 设置中手工添加本地 stdio 服务。'
  }

  // Persist only a one-way fingerprint of any native entry, including optional fields a user can edit.
  function ordered(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(ordered)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => [key, ordered(item)]))
    return value
  }
  const fingerprint = (scope: string, value: unknown) => io.sha(JSON.stringify([scope, ordered(value)]))

  function registry(home: string, podpost: string, node?: string, env = process.env) {
    const installation = io.target(podpost)
    const ledger = path.join(installation.root, 'agents.json')
    const ownership = () => installation.open(false) ? row(io.json(ledger, 0o077)) : {}
    const envValue = (name: string) => windows ? io.windowsPaths.value(env, name) : env[name]
    const absolute = windows ? io.windowsPaths.absolute : path.isAbsolute
    const scopeRoot = (candidate: string | undefined, fallback: string) => {
      if (candidate && !absolute(candidate)) throw new Error('invalid_agent_profile')
      return candidate || fallback
    }

    function targetPath(id: string) {
      if (id === 'claude') return path.join(scopeRoot(envValue('CLAUDE_CONFIG_DIR'), home), '.claude.json')
      if (id === 'codex') return path.join(scopeRoot(envValue('CODEX_HOME'), path.join(home, '.codex')), 'config.toml')
      if (id === 'antigravity') {
        if (envValue('GEMINI_HOME')) throw new Error('unsupported_agent_profile')
        return path.join(home, '.gemini/config/mcp_config.json')
      }
      return path.join(scopeRoot(envValue('KIMI_CODE_HOME'), path.join(home, '.kimi-code')), 'mcp.json')
    }

    const cliName = (id: string) => id === 'antigravity' ? 'agy' : id
    const nodeBin = node ? [path.dirname(node)] : []
    const bins = windows ? io.windowsPaths.distinct([
      ...io.windowsPaths.directories(env), ...nodeBin,
      path.join(envValue('VOLTA_HOME') || path.join(home, '.volta'), 'bin'),
      path.join(envValue('CARGO_HOME') || path.join(home, '.cargo'), 'bin')
    ]) : [...new Set([
      ...(env.PATH ?? '').split(path.delimiter), ...nodeBin,
      ...['.local/bin', '.npm-global/bin', 'node24/bin'].map(dir => path.join(home, dir)),
      ...io.nvmBins(home, env),
      path.join(env.VOLTA_HOME || path.join(home, '.volta'), 'bin'),
      path.join(env.CARGO_HOME || path.join(home, '.cargo'), 'bin'),
      '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'
    ].filter(path.isAbsolute))]
    const clean = windows ? io.windowsPaths.environment(env, ['ELECTRON_RUN_AS_NODE', 'HOME']) : { ...env }
    delete clean.ELECTRON_RUN_AS_NODE

    function executable(id: string) {
      for (const dir of bins) {
        const file = path.join(dir, cliName(id) + (windows ? '.exe' : ''))
        try {
          fs.accessSync(file, fs.constants.X_OK)
          if (fs.statSync(file).isFile()) return file
        } catch { /* Try the next directory. */ }
      }
      throw new Error('cli_not_found')
    }

    function command(id: string, args: string[]) {
      const result = spawnSync(executable(id), args, {
        env: { ...clean, HOME: home, PATH: windows ? io.windowsPaths.pathList(bins) : bins.join(path.delimiter) }, cwd: home,
        encoding: 'utf8', timeout: 5000, maxBuffer: 512_000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
      })
      if (result.status !== 0) {
        if (id === 'codex' && /toml parse error|config\.toml[^\n]*invalid toml/i.test(result.stderr ?? '')) throw new Error('config_corrupt')
        throw new Error('cli_failed')
      }
      return result.stdout
    }

    function profileDirectory(dir: string, create = false) {
      const relative = path.relative(home, dir)
      if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
        profileDirectory(path.dirname(dir))
      }
      return io.agentDirectory(dir, create)
    }

    function jsonConfig(file: string) {
      const data = io.read(file, 0o022)
      if (!data?.length) return {}
      let parsed: unknown
      try { parsed = JSON.parse(data.toString()) }
      catch { throw new Error('config_corrupt') }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('config_corrupt')
      return row(parsed)
    }

    function read(id: string, scope: string): unknown {
      profileDirectory(path.dirname(scope))
      if (id === 'codex') {
        // Codex itself parses effective TOML and supplies its result as JSON.
        io.read(scope, 0o022)
        const output = command(id, ['mcp', 'list', '--json'])
        let rows: unknown
        try { rows = JSON.parse(output) } catch { throw new Error('cli_failed') }
        if (!Array.isArray(rows)) throw new Error('cli_failed')
        return rows.find(entry => row(entry).name === 'podpost')
      }
      const servers = jsonConfig(scope).mcpServers
      if (servers !== undefined && row(servers) !== servers) throw new Error('config_corrupt')
      if (id !== 'kimi') executable(id)
      return row(servers).podpost
    }

    function kimi(file: string, entry?: { command: string; args: string[] }) {
      const dir = path.dirname(file)
      if (!profileDirectory(dir)) profileDirectory(dir, true)
      const current = jsonConfig(file)
      const servers = row(current.mcpServers)
      if (current.mcpServers !== undefined && servers !== current.mcpServers) throw new Error('config_corrupt')
      if (entry) servers.podpost = entry
      else delete servers.podpost
      io.atomic(file, JSON.stringify({ ...current, mcpServers: servers }, null, 2) + '\n')
    }

    function add(id: string, file: string, wanted: string) {
      const launcher = installation.launcher
      if (id === 'kimi') return kimi(file, { command: wanted, args: [launcher] })
      if (id === 'claude') command(id, ['mcp', 'add', '--scope', 'user', '--transport', 'stdio', 'podpost', '--', wanted, launcher])
      if (id === 'codex') command(id, ['mcp', 'add', 'podpost', '--', wanted, launcher])
      if (id === 'antigravity') command(id, ['mcp', 'add', '--type', 'stdio', 'podpost', wanted, launcher])
    }

    function remove(id: string, file: string) {
      if (id === 'kimi') return kimi(file)
      command(id, id === 'claude' ? ['mcp', 'remove', '--scope', 'user', 'podpost'] : ['mcp', 'remove', 'podpost'])
    }

    function launcherCommand(id: string, entry: unknown): string | undefined {
      const data = row(entry)
      const transport = id === 'codex' ? row(data.transport) : data
      const server = typeof transport.command === 'string' ? transport : data
      if (typeof server.command === 'string' && data.enabled !== false && data.disabled !== true &&
        Array.isArray(server.args) && server.args.length === 1 && server.args[0] === installation.launcher) return server.command
    }

    function legacyHelper(id: string, entry: unknown, currentNode?: string) {
      if (!currentNode || !io.isHelper(currentNode)) return false
      const data = row(entry)
      const wrapped = id === 'codex' && typeof row(data.transport).command === 'string'
      const server = wrapped ? row(data.transport) : data
      if (wrapped && !Object.entries(data).every(([key, value]) => key === 'transport' ||
        (key === 'name' && value === 'podpost') || (key === 'enabled' && value === true) ||
        (['disabled_reason', 'startup_timeout_sec', 'tool_timeout_sec'].includes(key) && value === null) ||
        (key === 'auth_status' && value === 'unsupported'))) return false
      return Object.entries(server).every(([key, value]) => ['command', 'args'].includes(key) ||
        (key === 'type' && value === 'stdio') || (key === 'env' && (value === null || (row(value) === value && !Object.keys(row(value)).length))) ||
        (wrapped && ((key === 'cwd' && value === null) || (key === 'env_vars' && Array.isArray(value) && !value.length))))
    }

    function reconcile(agents: OrcaInstalledAgent[], write = false): McpEntryStatus[] {
      const states = new Map<string, Omit<McpEntryStatus, 'id' | 'label' | 'kind'>>()
      const owners = ownership()
      for (const { id } of agents) {
        const key = family(id)
        if (states.has(key)) continue
        if (!supported(key)) {
          states.set(key, { state: 'manual', manualHint: manual(id) })
          continue
        }
        let configPath: string | undefined
        try {
          const scope = configPath = targetPath(key)
          const dir = path.dirname(scope)
          if (!profileDirectory(dir) && (key === 'codex' || !write)) {
            configPath = dir
            throw new Error('dir_missing')
          }
          const entry = read(key, scope)
          const saved = row(owners[key])
          if (saved.scope && saved.scope !== scope) {
            states.set(key, { state: 'conflict', code: 'agent_profile_changed', errorKind: 'conflict', configPath,
              detail: 'Agent 的用户配置位置已变化。请切回原配置后重试。' })
            continue
          }
          const owned = entry !== undefined && saved.digest === fingerprint(scope, entry)
          const currentNode = launcherCommand(key, entry)
          // A stale exact launcher registration can predate the ownership entry, or its
          // CLI's config projection can change independently of the stored fingerprint.
          const repair = write && !!node && currentNode !== node && legacyHelper(key, entry, currentNode)
          if (entry !== undefined && !owned && !repair) {
            states.set(key, { state: 'conflict', code: 'external_registration', errorKind: 'conflict', configPath,
              detail: '已存在其他来源的 podpost 配置。请在该 Agent 中查看后再重试。' })
            continue
          }
          if (write && node && currentNode !== node) {
            if (entry !== undefined && key !== 'kimi') {
              if (fingerprint(scope, read(key, scope)) !== fingerprint(scope, entry)) throw new Error('agent_config_changed')
              remove(key, scope)
              if (read(key, scope) !== undefined) throw new Error('agent_removal_failed')
            }
            add(key, scope, node)
            const written = read(key, scope)
            if (launcherCommand(key, written) !== node) throw new Error('agent_readback_failed')
            owners[key] = { scope, digest: fingerprint(scope, written) }
            io.atomic(ledger, JSON.stringify(owners))
            states.set(key, { state: 'managed', managedByPodpost: true })
          } else {
            states.set(key, owned ? { state: 'managed', managedByPodpost: true } : { state: 'manual', manualHint: '安装或同步后由 Podpost 注册。' })
          }
        } catch (error) {
          const cause = error instanceof Error ? error.message : ''
          const errorKind = cause === 'cli_not_found' ? 'cli_failed' :
            cause === 'dir_missing' || cause === 'config_corrupt' || cause === 'cli_failed' ? cause : 'other'
          const detail = errorKind === 'dir_missing' ? '配置目录不存在。请先启动此 Agent 或创建配置目录，再重试同步。' :
            errorKind === 'config_corrupt' ? '配置文件无法解析。请修复配置语法后重试同步。' :
            cause === 'cli_not_found' ? `未找到可执行的 ${cliName(key)}。请安装该 CLI 或将其加入 PATH 后重试同步。` :
            errorKind === 'cli_failed' ? `${cliName(key)} 命令执行失败。请检查 CLI 安装和用户配置权限后重试。` :
            '无法安全地读取或更新 Agent 配置。请检查配置路径和访问权限。'
          states.set(key, { state: 'failed', code: 'agent_registration_failed', errorKind, ...(configPath && { configPath }), detail })
        }
      }
      return agents.map(({ id, name }) => ({ id, label: name, kind: 'agent', ...states.get(family(id))! }))
    }

    function uninstall() {
      const owners = ownership()
      for (const id of Object.keys(owners).filter(supported)) {
        const scope = targetPath(id), entry = read(id, scope)
        const saved = row(owners[id])
        if (saved.scope !== scope) throw new Error('agent_profile_changed')
        if (entry !== undefined && fingerprint(scope, entry) === saved.digest) {
          remove(id, scope)
          if (read(id, scope) !== undefined) throw new Error('agent_removal_failed')
        }
        delete owners[id]
        io.atomic(ledger, JSON.stringify(owners))
      }
    }

    // Listing candidates must never run a coding-agent CLI: even list commands can create a profile.
    function preview(agents: OrcaInstalledAgent[]): McpEntryStatus[] {
      return agents.map(({ id, name: label }) => {
        const entry = { id, label, kind: 'agent' as const, state: 'manual' as const }
        if (!supported(id)) return { ...entry, manualHint: manual(id) }
        try { return { ...entry, state: 'needs_consent', configPath: targetPath(family(id)) } }
        catch { return { ...entry, state: 'failed', code: 'unsupported_agent_profile' } }
      })
    }
    return { reconcile, uninstall, preview }
  }
  return { registry, supported }
}

export const agentRegistry = agentRuntime(loadBuiltin, installer)

const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(item => item && typeof item === 'object') as Row[] : []
const quote = (value: string) => /^[a-zA-Z0-9_/.-]+$/.test(value) ? value : "'" + value.replace(/'/g, "'\\''") + "'"

export class McpBots {
  constructor(private readonly run: RunOrca) {}

  list(environment: string) {
    return this.run(['bot', 'list', '--environment', environment], { remote: environment !== 'local' }).then(result =>
      rows(result.bots).filter(bot => typeof bot.name === 'string' && !bot.server && !bot.client).map(bot => bot.name as string))
  }

  private async inspect(environment: string, name: string, owned?: string) {
    const remote = environment !== 'local'
    const scope = ['--bot', name, '--environment', environment]
    const result = await this.run(['bot', 'tools', ...scope], { remote })
    if (!Array.isArray(result.own) || !Array.isArray(result.inherited)) throw new Error('bot_tools_unavailable')
    const own = rows(result.own).find(tool => tool.name === 'podpost')
    const digest = own && typeof own.detail === 'string' ? installer.sha(own.detail) : undefined
    const shared = !own && result.hostMcpServers === true
      && rows((await this.run(['mcp', 'list', '--environment', environment], { remote })).servers).some(tool => tool.name === 'podpost')
    const inherited = !own && (shared || rows(result.inherited).some(tool => tool.name === 'podpost'))
    const managed = !!digest && digest === owned
    const status: McpEntryStatus = {
      id: name, label: name, kind: 'bot',
      state: managed ? 'managed' : own ? 'existing' : inherited ? 'inherited' : 'manual',
      canToggle: managed || (!own && !inherited),
      ...(managed && { managedByPodpost: true })
    }
    return { status, own, digest, scope, remote }
  }

  status(environment: string, name: string, owned?: string) {
    return this.inspect(environment, name, owned).then(result => result.status)
  }

  async toggle(environment: string, name: string, enabled: boolean, owned: string | undefined, command?: { node: string; launcher: string }) {
    const before = await this.inspect(environment, name, owned)
    if (!enabled && before.status.managedByPodpost) {
      await this.run(['bot', 'tools', 'rm', 'podpost', ...before.scope], { remote: before.remote })
      if ((await this.inspect(environment, name)).own) throw new Error('bot_removal_failed')
      return
    }
    if (!enabled || before.status.state !== 'manual') return before.status.managedByPodpost ? owned : undefined
    if (!command) throw codedError('unavailable', '请先同步该主机的 MCP')
    const source = quote(command.node) + ' ' + quote(command.launcher)
    await this.run(['bot', 'tools', 'add', source, '--name', 'podpost', ...before.scope], { remote: before.remote })
    const after = await this.inspect(environment, name)
    if (after.own?.detail !== source || !after.digest) throw new Error('bot_readback_failed')
    return after.digest
  }
}
