// Standalone panel daemon entry & CLI controller.
// Bundled by `scripts/build-standalone-panel.mjs` into `agent/panel-daemon.cjs`
// with zero external npm dependencies.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { openInBrowser, type BrowserSpawn } from './browser'
import {
  defaultPodpostHome,
  isPidAlive,
  probeDaemonHealth,
  readPanelState,
  removePanelState,
  withStartupLock,
  type PanelLockState
} from './lock'
import { startStandaloneServer, type StandaloneServerOptions } from './server'
import { createDefaultPlatformAdapters } from './platform-adapters'
import { T3CodeMcpHelper, type T3CodeMcpTargetId } from '../host/t3code-mcp'

export {
  defaultPodpostHome,
  isPidAlive,
  probeDaemonHealth,
  readPanelState,
  removePanelState,
  startStandaloneServer
}

export type PanelStatusResult = {
  running: boolean
  pid?: number
  port?: number
  url?: string
  version?: string
  startedAt?: number
}

export type EnsureDaemonOptions = {
  podpostHome?: string
  port?: number
  open?: boolean
  daemonScript?: string
  panelHtmlPath?: string
  browserSpawn?: BrowserSpawn
  timeoutMs?: number
}

export type EnsureDaemonResult = {
  running: true
  reused: boolean
  pid: number
  port: number
  url: string
  opened: boolean
}

function resolveDefaultHtmlPath(): string | undefined {
  const fromEnv = process.env.PODPOST_PANEL_HTML?.trim()
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const candidates = [
    typeof __dirname === 'string' ? join(__dirname, 'panel-ui.html') : '',
    join(process.cwd(), 'agent', 'panel-ui.html')
  ]
  return candidates.find(path => path && existsSync(path))
}

function resolveDaemonScript(explicit?: string): string {
  if (explicit && existsSync(explicit)) return explicit
  const candidates = [
    typeof __filename === 'string' && __filename.endsWith('.cjs') ? __filename : '',
    typeof __dirname === 'string' ? join(__dirname, 'panel-daemon.cjs') : '',
    join(process.cwd(), 'agent', 'panel-daemon.cjs')
  ]
  const found = candidates.find(path => path && existsSync(path))
  if (!found) {
    throw new Error('找不到 agent/panel-daemon.cjs，请先运行 node scripts/build-standalone-panel.mjs')
  }
  return found
}

export async function panelStatus(options: { podpostHome?: string } = {}): Promise<PanelStatusResult> {
  const podpostHome = options.podpostHome ?? defaultPodpostHome()
  const state = readPanelState(podpostHome)
  if (!state) return { running: false }
  const healthy = await probeDaemonHealth(state)
  if (!healthy) {
    if (!isPidAlive(state.pid)) removePanelState(podpostHome, state.pid)
    return { running: false }
  }
  return {
    running: true,
    pid: state.pid,
    port: state.port,
    url: state.url,
    version: state.version,
    startedAt: state.startedAt
  }
}

export async function stopPanelDaemon(options: { podpostHome?: string; timeoutMs?: number } = {}): Promise<{ stopped: boolean; pid?: number }> {
  const podpostHome = options.podpostHome ?? defaultPodpostHome()
  const state = readPanelState(podpostHome)
  if (!state) return { stopped: false }
  const timeoutMs = options.timeoutMs ?? 5_000

  const aliveBefore = isPidAlive(state.pid)
  if (!aliveBefore) {
    removePanelState(podpostHome, state.pid)
    return { stopped: false }
  }

  // Ask the daemon to shut down gracefully over authenticated local HTTP first.
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1500)
    try {
      await fetch(`http://127.0.0.1:${state.port}/api/shutdown`, {
        method: 'POST',
        headers: { 'X-Podpost-Token': state.token },
        signal: controller.signal
      })
    } finally {
      clearTimeout(timer)
    }
  } catch {
    // Fall back to SIGTERM below.
  }

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(state.pid)) {
      removePanelState(podpostHome, state.pid)
      return { stopped: true, pid: state.pid }
    }
    await new Promise(resolve => setTimeout(resolve, 60))
  }

  try {
    process.kill(state.pid, 'SIGTERM')
  } catch {
    // Already gone.
  }
  const killDeadline = Date.now() + 2_000
  while (Date.now() < killDeadline) {
    if (!isPidAlive(state.pid)) break
    await new Promise(resolve => setTimeout(resolve, 60))
  }
  removePanelState(podpostHome, state.pid)
  return { stopped: !isPidAlive(state.pid), pid: state.pid }
}

export async function ensurePanelDaemon(options: EnsureDaemonOptions = {}): Promise<EnsureDaemonResult> {
  const podpostHome = options.podpostHome ?? defaultPodpostHome()
  const shouldOpen = options.open !== false
  const openUrl = async (state: PanelLockState): Promise<boolean> => {
    if (!shouldOpen) return false
    return openInBrowser(`${state.url}/#token=${state.token}`, { spawnImpl: options.browserSpawn })
  }

  // Fast path: reuse an already-running healthy daemon.
  const existing = readPanelState(podpostHome)
  if (existing && (await probeDaemonHealth(existing))) {
    const opened = await openUrl(existing)
    return { running: true, reused: true, pid: existing.pid, port: existing.port, url: existing.url, opened }
  }

  return withStartupLock(podpostHome, async () => {
    const rechecked = readPanelState(podpostHome)
    if (rechecked && (await probeDaemonHealth(rechecked))) {
      const opened = await openUrl(rechecked)
      return { running: true, reused: true, pid: rechecked.pid, port: rechecked.port, url: rechecked.url, opened }
    }
    if (rechecked && !isPidAlive(rechecked.pid)) {
      removePanelState(podpostHome, rechecked.pid)
    }

    const script = resolveDaemonScript(options.daemonScript)
    const args = [script, '--foreground']
    if (options.port && options.port > 0) args.push('--port', String(options.port))
    const htmlPath = options.panelHtmlPath ?? resolveDefaultHtmlPath()
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PODPOST_HOME: podpostHome,
      ...(htmlPath ? { PODPOST_PANEL_HTML: htmlPath } : {})
    }

    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: true,
      env
    })
    let spawnError: Error | null = null
    child.once('error', error => { spawnError = error })
    child.unref()

    const deadline = Date.now() + (options.timeoutMs ?? 8_000)
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError
      const state = readPanelState(podpostHome)
      if (state && (!child.pid || state.pid === child.pid) && (await probeDaemonHealth(state))) {
        const opened = await openUrl(state)
        return { running: true, reused: false, pid: state.pid, port: state.port, url: state.url, opened }
      }
      await new Promise(resolve => setTimeout(resolve, 80))
    }

    throw new Error('启动 Podpost 本地独立面板守护进程超时')
  })
}

export async function runForegroundDaemon(options: StandaloneServerOptions = {}): Promise<void> {
  const handle = await startStandaloneServer({
    ...options,
    ...(!options.adapters && !options.createAdapters
      ? { createAdapters: callbacks => createDefaultPlatformAdapters(callbacks) }
      : {}),
    panelHtmlPath: options.panelHtmlPath ?? resolveDefaultHtmlPath()
  })

  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    await handle.close()
    process.exit(0)
  }
  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())

  if (process.argv.includes('--print-ready')) {
    process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, port: handle.port, url: handle.url }) + '\n')
  }
}

export async function runT3CodeMcpCli(argv: string[]): Promise<number> {
  const json = argv.includes('--json')
  const firstPositional = argv.find(a => !a.startsWith('-'))
  if (firstPositional && !['preview', 'install', 'uninstall'].includes(firstPositional)) {
    process.stderr.write(`podpost t3code-mcp: 未知子命令 ${firstPositional}（支持 preview | install | uninstall）\n`)
    return 2
  }
  const doInstall = argv.includes('--install') || firstPositional === 'install'
  const doUninstall = argv.includes('--uninstall') || firstPositional === 'uninstall'
  const targets: T3CodeMcpTargetId[] = []
  let consentId = ''
  let t3BaseDir = ''
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--consent' && argv[i + 1]) { consentId = argv[++i]!; continue }
    if (arg.startsWith('--consent=')) { consentId = arg.slice('--consent='.length); continue }
    if (arg === '--t3-dir' && argv[i + 1]) { t3BaseDir = argv[++i]!; continue }
    if (arg.startsWith('--t3-dir=')) { t3BaseDir = arg.slice('--t3-dir='.length); continue }
    if (arg === '--target' && argv[i + 1]) { targets.push(argv[++i]! as T3CodeMcpTargetId); continue }
    if (arg.startsWith('--target=')) { targets.push(arg.slice('--target='.length) as T3CodeMcpTargetId); continue }
  }
  const helper = new T3CodeMcpHelper({
    ...(t3BaseDir ? { t3BaseDir } : {}),
    ...(process.env.PODPOST_HOME ? { podpostDir: process.env.PODPOST_HOME } : {})
  })
  const filter = targets.length ? targets : undefined
  if (doUninstall) {
    const result = await helper.uninstall({ targets: filter })
    process.stdout.write((json ? JSON.stringify(result) : `已卸载 T3 Code MCP 配置（已移除 ${result.removed.length} 项，跳过 ${result.skipped.length} 项）`) + '\n')
    return 0
  }
  if (doInstall) {
    if (!consentId) {
      process.stderr.write('podpost t3code-mcp: --install 需要先运行 --preview 获取 --consent <consentId>\n')
      return 2
    }
    const result = await helper.install({ confirmed: true, consentId, targets: filter })
    process.stdout.write((json ? JSON.stringify(result) : `已完成 T3 Code MCP 安装（已写入 ${result.installed.length} 项，跳过 ${result.skipped.length} 项）`) + '\n')
    return 0
  }
  const preview = helper.preview({ targets: filter })
  if (json) {
    process.stdout.write(JSON.stringify(preview) + '\n')
  } else {
    const lines = [
      `consentId: ${preview.consentId}`,
      ...preview.targets.map(t => `  - ${t.id}: ${t.configPath} (${t.state})`)
    ]
    process.stdout.write(lines.join('\n') + '\n')
  }
  return 0
}

export async function runPanelCli(argv: string[]): Promise<number> {
  const json = argv.includes('--json')
  const noOpen = argv.includes('--no-open')
  const stop = argv.includes('--stop')
  const status = argv.includes('--status')
  const foreground = argv.includes('--foreground') || argv.includes('--serve')

  let port: number | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--port') {
      const next = argv[i + 1]
      const parsed = Number(next)
      if (!next || !Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        const msg = '--port 必须是 1..65535 的整数'
        process.stderr.write(`podpost panel: ${msg}\n`)
        return 2
      }
      port = parsed
      i++
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length))
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        const msg = '--port 必须是 1..65535 的整数'
        process.stderr.write(`podpost panel: ${msg}\n`)
        return 2
      }
      port = parsed
    }
  }

  const podpostHome = defaultPodpostHome()
  if (foreground) {
    await runForegroundDaemon({ port, podpostHome })
    return 0
  }

  if (stop) {
    const result = await stopPanelDaemon({ podpostHome })
    if (json) process.stdout.write(JSON.stringify(result) + '\n')
    else process.stdout.write(result.stopped ? `已停止 Podpost 本地面板（pid ${result.pid}）\n` : 'Podpost 本地面板未运行\n')
    return 0
  }

  if (status) {
    const result = await panelStatus({ podpostHome })
    if (json) process.stdout.write(JSON.stringify(result) + '\n')
    else process.stdout.write(result.running ? `运行中：${result.url}（pid ${result.pid}）\n` : '未运行\n')
    return 0
  }

  const result = await ensurePanelDaemon({ podpostHome, port, open: !noOpen })
  if (json) {
    process.stdout.write(JSON.stringify(result) + '\n')
  } else {
    const label = result.reused ? '已复用运行中的 Podpost 本地面板' : '已启动 Podpost 本地面板'
    process.stdout.write(`${label}：${result.url}（pid ${result.pid}）\n`)
  }
  return 0
}

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  runPanelCli(process.argv.slice(2)).then(
    code => { if (code !== 0) process.exitCode = code },
    error => {
      process.stderr.write(`podpost panel: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    }
  )
}
