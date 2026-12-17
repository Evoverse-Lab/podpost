import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { McpEntryStatus, McpRemotePreview, OrcaInstalledAgent } from './protocol'
import type { OrcaCli } from './orca-bridge'
import { installer, type McpCredential, type McpNode, type McpPayload } from './mcp-installer'
import { readFileSync } from 'node:fs'
import { agentRegistry } from './mcp-agents'
import { codedError } from './util'

type RunOrca = OrcaCli['run']
type Probe = { user: string; identity: string; launcher: string; node: McpNode }
export type McpRemoteBinding = { environmentId: string; name: string; anchor: string; sshAlias: string; config: string; probe: Probe }
type Operation =
  | { action: 'probe' | 'status' | 'clear' | 'uninstall' }
  | { action: 'install'; payload: McpPayload }
  | { action: 'account'; credential: McpCredential }
  | { action: 'agents'; agents: OrcaInstalledAgent[]; write: boolean }

export type WireFrame = Operation & { identity?: string }
export type WireResult = Probe & { version?: string; account?: 'absent' | 'synced' | 'unknown'; entries?: McpEntryStatus[] }
export type McpEnvironment = { id: string; name: string; sshAlias?: string; connected?: boolean }
type Target = McpEnvironment & { anchor?: string }
type Consent = { binding: McpRemoteBinding; owner: string; mode: 'once' | 'auto'; expires: number; agents: OrcaInstalledAgent[] }
const CONSENT_MS = 5 * 60_000
const scriptDelimiter = 'PODPOST_END_STATIC_SCRIPT'
const sshScript = readFileSync(new URL('./mcp-ssh.cjs', import.meta.url), 'utf8')
const MAX_FRAME = 2_000_000
const sshOptions = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
  '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes',
  '-o', 'PermitLocalCommand=no', '-o', 'RemoteCommand=none',
  '-o', 'ConnectTimeout=5', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2']

/** SSH stderr and remote exception text can include shell or application config. */
export function sshProcess(args: string[], input?: string, identity?: string, current = () => true): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env }
    for (const name of Object.keys(env)) if (/^(ORCA_|PODPOST_)/i.test(name) || /(?:TOKEN|API[_-]?KEY|SECRET|PASSWORD)$/i.test(name)) delete env[name]
    const child = spawn('ssh', args, { env, stdio: ['pipe', 'pipe', 'ignore'] })
    let stdout = ''
    let failed = false
    let sent = false
    const timeout = setTimeout(() => { failed = true; child.kill('SIGKILL') }, 25_000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length + chunk.length > 512_000) { failed = true; child.kill('SIGKILL') }
      else stdout += chunk
      if (!sent && input !== undefined) {
        const handshake = /(?:^|\n)PODPOST_IDENTITY ([a-f0-9]{64})\r?\n/.exec(stdout)
        if (!handshake) return
        sent = true
        if ((!identity || handshake[1] === identity) && current()) child.stdin.end(input)
        else { failed = true; child.kill('SIGKILL') }
      }
    })
    child.stdin.on('error', () => {})
    child.on('error', () => { clearTimeout(timeout); reject(new Error('ssh_unavailable')) })
    child.on('close', (code: number | null) => {
      clearTimeout(timeout)
      if (failed || code !== 0) reject(new Error('ssh_unavailable'))
      else resolve(stdout)
    })
    if (input === undefined) child.stdin.end()
    else child.stdin.write(sshScript + '\n' + scriptDelimiter + '\n')
  })
}

const remoteCommand = `
unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE NODE_V8_COVERAGE ELECTRON_RUN_AS_NODE
[ -n "$NVM_DIR" ] || NVM_DIR="$HOME/.nvm"
for node_bin in "$(command -v node 2>/dev/null)" "$HOME/node24/bin/node" "$NVM_DIR"/versions/node/*/bin/node "$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
  case "$node_bin" in /*) ;; *) continue ;; esac
  [ -x "$node_bin" ] || continue
  if "$node_bin" -e 'process.exit(!process.versions.electron && process.release.name === "node" && Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' >/dev/null 2>&1; then
    # Feed the shipped script to node -; descriptor 3 carries only the JSON operation.
    exec 3<&0
    while IFS= read -r line; do
      [ "$line" != "${scriptDelimiter}" ] || break
      printf '%s\\n' "$line"
    done | "$node_bin" - 3<&3
    exit $?
  fi
done
printf '\\nPODPOST_MCP {"ok":false,"code":"needs_node"}\\n'
`

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function rows(value: unknown) { return Array.isArray(value) ? value.map(object) : [] }
const text = (value: unknown) => typeof value === 'string' ? value : ''

function aliasValue(input: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/.test(input)) throw codedError('invalid_params', '请输入已配置的 SSH 别名')
  return input
}

export class McpRemote {
  private readonly approvals = new Map<string, Consent>()
  constructor(private readonly run: RunOrca, private readonly ssh = sshProcess, private readonly now = Date.now) {}

  private orca(args: string[], remote = false) {
    return this.run(args, { remote }).catch(() => { throw codedError('offline', '无法读取 Orca 的主机或 Agent 状态') })
  }

  private async hosts() {
    // Host discovery is local by definition; Orca rejects even --environment local.
    const { hosts } = await this.orca(['host', 'list'])
    if (!Array.isArray(hosts)) throw codedError('offline', '无法读取 Orca 的主机状态')
    return rows(hosts)
  }

  private async describe(env: Record<string, unknown>, hosts: Record<string, unknown>[]): Promise<Target> {
    const id = text(env.id), name = text(env.name)
    const detail: Record<string, unknown> = text(object(env.orcadDeployment).sshTargetId) ? env :
      await this.orca(['environment', 'show', '--environment', id]).then(result => object(result.environment)).catch(() => ({}))
    const verified = !detail.id || detail.id === id ? detail : {}
    const { sshTargetId, sshTargetGeneration } = object(verified.orcadDeployment)
    const matches = hosts.filter(host => host.kind === 'ssh' && (sshTargetId ? host.id === sshTargetId : host.name === name))
    const ssh = matches.length === 1 ? matches[0] : undefined
    if (!ssh || !text(ssh.id) || !text(ssh.name)) return { id, name }
    return {
      id, name, sshAlias: text(ssh.name),
      ...(typeof ssh.connected === 'boolean' && { connected: ssh.connected }),
      anchor: JSON.stringify([ssh.id, Number.isSafeInteger(sshTargetGeneration) ? sshTargetGeneration : null])
    }
  }

  async environments(): Promise<McpEnvironment[]> {
    const hosts = await this.hosts()
    return Promise.all(hosts.filter(h => h.kind === 'environment' && text(h.id) && text(h.name))
      .map(h => this.describe(h, hosts)))
  }

  private async target(id: string) {
    if (!id || id === 'local') throw codedError('invalid_params', '请选择已配对的远端主机')
    const hosts = await this.hosts()
    const environments = hosts.filter(h => h.kind === 'environment')
    const byName = environments.filter(h => h.name === id)
    const env = environments.find(h => h.id === id) ?? (byName.length === 1 ? byName[0] : undefined)
    if (!env) throw codedError('not_found', '环境未配对')
    const target = await this.describe(env, hosts)
    if (!target.anchor || !target.sshAlias) {
      throw codedError('needs_link', '此环境尚无可验证的 SSH 绑定')
    }
    return { id: target.id, name: target.name, alias: target.sshAlias, anchor: target.anchor }
  }

  private async connection(alias: string) {
    const config = await this.ssh(['-G', ...sshOptions, '--', alias])
    // Hash only the settings that determine the endpoint and its host-key trust.
    const effective = config.split(/\r?\n/).filter(line =>
      /^(hostname|user|port|proxycommand|proxyjump|hostkeyalias|userknownhostsfile|globalknownhostsfile|knownhostscommand) /.test(line))
    if (!effective.some(line => line.startsWith('hostname '))) throw new Error('ssh_unavailable')
    return installer.sha(effective.join('\n'))
  }

  private async wire(alias: string, operation: Operation, identity?: string, current?: () => boolean): Promise<WireResult> {
    const body = JSON.stringify({ ...operation, ...(identity && { identity }) } satisfies WireFrame)
    if (Buffer.byteLength(body) > MAX_FRAME) throw codedError('invalid_params', 'MCP 同步载荷过大')
    let stdout: string
    try { stdout = await this.ssh([...sshOptions, '--', alias, remoteCommand], body, identity, current) }
    catch { throw codedError('offline', '远端 SSH 不可用') }
    const line = stdout.split(/\r?\n/).reverse().find(value => value.startsWith('PODPOST_MCP '))
    if (!line) throw codedError('partial', '远端没有返回 MCP 操作结果')
    let doc: Record<string, unknown>
    try { doc = object(JSON.parse(line.slice('PODPOST_MCP '.length))) }
    catch { throw codedError('partial', '远端 MCP 回执格式无效') }
    if (doc.ok !== true) {
      if (doc.code === 'needs_node') throw codedError('needs_node', '远端需要可用的 Node 20 或更新版本')
      if (doc.code === 'identity_changed') throw codedError('needs_link', '远端系统身份已变化，请重新绑定')
      if (doc.code === 'account_conflict') throw codedError('partial', '远端已有此安装未接管的账号文件')
      throw codedError('partial', '远端 MCP 操作失败')
    }
    const result = object(doc.result)
    if (!text(result.user) || !/^[a-f0-9]{64}$/.test(text(result.identity)) || !text(result.launcher).startsWith('/') ||
        !text(object(result.node).path).startsWith('/') || !text(object(result.node).version)) {
      throw codedError('partial', '远端 MCP 回执格式无效')
    }
    return result as WireResult
  }

  async agents(environment: string): Promise<OrcaInstalledAgent[]> {
    const result = await this.orca(['agent', 'installed', '--environment', environment], environment !== 'local')
    if (!Array.isArray(result.agents)) throw new Error('agent_inventory_unavailable')
    return rows(result.agents).filter(row => text(row.id) && text(row.name)).map(row => ({ id: text(row.id), name: text(row.name) }))
  }

  async preview(environment: string, suppliedAlias: string | undefined, mode: Consent['mode'], owner: string, willSyncAccount: boolean): Promise<McpRemotePreview> {
    if (mode !== 'auto' && mode !== 'once') throw codedError('invalid_params', '远端同步模式无效')
    const { id: environmentId, name, anchor, alias } = await this.target(environment)
    const sshAlias = aliasValue(suppliedAlias?.trim() || alias)
    const config = await this.connection(sshAlias).catch(() => { throw codedError('needs_link', 'SSH 别名不可用') })
    const [probe, agents] = await Promise.all([this.wire(sshAlias, { action: 'probe' }), this.agents(name)])
    const consentId = randomUUID()
    for (const [key, item] of this.approvals) if (item.expires <= this.now() || item.binding.environmentId === environmentId) this.approvals.delete(key)
    this.approvals.set(consentId, { binding: { environmentId, name, anchor, sshAlias, config, probe }, owner, mode, agents, expires: this.now() + CONSENT_MS })
    return {
      consentId, environmentId, name, sshAlias, remoteUser: probe.user, node: probe.node, willSyncAccount,
      willRegisterAgents: agents.filter(agent => agentRegistry.supported(agent.id)).map(agent => agent.id),
      manualAgents: agents.filter(agent => !agentRegistry.supported(agent.id)).map(agent => agent.id), mode
    }
  }

  discardPreviews() { this.approvals.clear() }

  async consume(input: {environmentId: string; sshAlias?: string; consentId?: string}, mode: Consent['mode'], owner: string) {
    const key = input.consentId ?? ''
    const item = this.approvals.get(key)
    if (!item || item.expires <= this.now() || item.owner !== owner || item.mode !== mode ||
        ![item.binding.environmentId, item.binding.name].includes(input.environmentId) ||
        (input.sshAlias !== undefined && input.sshAlias.trim() !== item.binding.sshAlias)) {
      throw codedError('invalid_params', '远端授权已失效，请重新预览')
    }
    this.approvals.delete(key)
    await this.validate(item.binding)
    return item
  }

  async validate(binding: McpRemoteBinding) {
    const current = await this.target(binding.environmentId)
    if (current.anchor !== binding.anchor || await this.connection(binding.sshAlias) !== binding.config) {
      throw codedError('needs_link', '配对或 SSH 绑定已变化，请重新预览')
    }
  }

  async execute(binding: McpRemoteBinding, operation: Operation, cleanup = false, current = () => true) {
    // A removed pairing can still receive cleanup over its original SSH destination.
    if (cleanup) {
      if (await this.connection(binding.sshAlias) !== binding.config) throw codedError('needs_link', '旧 SSH 绑定已变化，清理尚未完成')
    } else await this.validate(binding)
    if (!current()) throw codedError('needs_consent', '同步授权已变化')
    const result = await this.wire(binding.sshAlias, operation, binding.probe.identity, current)
    if (result.user !== binding.probe.user || result.identity !== binding.probe.identity) throw codedError('needs_link', '远端确认的身份已变化')
    return result
  }
}
