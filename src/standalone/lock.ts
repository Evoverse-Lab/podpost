// Single-instance lock and private `0600` panel state file (`~/.podpost/panel.json`).
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type PanelLockState = {
  pid: number
  port: number
  url: string
  token: string
  startedAt: number
  version: string
}

export function defaultPodpostHome(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.PODPOST_HOME?.trim()
  if (custom) return custom
  return join(env.HOME?.trim() || homedir(), '.podpost')
}

export function panelStatePath(podpostHome = defaultPodpostHome()): string {
  return join(podpostHome, 'panel.json')
}

function lockFilePath(podpostHome = defaultPodpostHome()): string {
  return join(podpostHome, 'panel.lock')
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export function readPanelState(podpostHome = defaultPodpostHome()): PanelLockState | null {
  const file = panelStatePath(podpostHome)
  let stat
  try {
    stat = lstatSync(file)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return null
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    if (stat.uid !== process.getuid()) return null
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<PanelLockState>
    if (
      !raw ||
      typeof raw !== 'object' ||
      !Number.isInteger(raw.pid) ||
      !Number.isInteger(raw.port) ||
      raw.port! <= 0 ||
      raw.port! > 65535 ||
      typeof raw.url !== 'string' ||
      typeof raw.token !== 'string' ||
      !raw.token
    ) {
      return null
    }
    return {
      pid: raw.pid!,
      port: raw.port!,
      url: raw.url,
      token: raw.token,
      startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0,
      version: typeof raw.version === 'string' ? raw.version : ''
    }
  } catch {
    return null
  }
}

/** Atomically writes `~/.podpost/panel.json` with `0600` permissions. */
export function writePanelState(podpostHome: string, state: PanelLockState): string {
  ensurePrivateDir(podpostHome)
  const target = panelStatePath(podpostHome)
  const stage = join(podpostHome, `panel-${randomUUID()}.tmp`)
  const fd = openSync(stage, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(state, null, 2) + '\n', 'utf8')
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(stage, target)
  } catch (error) {
    rmSync(stage, { force: true })
    throw error
  }
  return target
}

export function removePanelState(podpostHome = defaultPodpostHome(), expectedPid?: number): void {
  const file = panelStatePath(podpostHome)
  if (expectedPid !== undefined) {
    const current = readPanelState(podpostHome)
    if (current && current.pid !== expectedPid) return
  }
  rmSync(file, { force: true })
}

/** Probes `GET http://127.0.0.1:<port>/api/health` and verifies PID matches. */
export async function probeDaemonHealth(state: PanelLockState, timeoutMs = 1500): Promise<boolean> {
  if (!isPidAlive(state.pid)) return false
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`http://127.0.0.1:${state.port}/api/health`, {
      method: 'GET',
      signal: controller.signal
    })
    if (!response.ok) return false
    const body = (await response.json().catch(() => null)) as { ok?: boolean; pid?: number } | null
    return body?.ok === true && body.pid === state.pid
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** Exclusive startup lock so concurrent `podpost panel` invocations serialize cleanly. */
export async function withStartupLock<T>(podpostHome: string, fn: () => Promise<T>, timeoutMs = 10_000): Promise<T> {
  ensurePrivateDir(podpostHome)
  const lockPath = lockFilePath(podpostHome)
  const deadline = Date.now() + timeoutMs
  let acquired = false

  while (!acquired) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8')
      } finally {
        closeSync(fd)
      }
      acquired = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error
      try {
        const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number; at?: number }
        const stale = (typeof raw?.pid === 'number' && !isPidAlive(raw.pid)) || (typeof raw?.at === 'number' && Date.now() - raw.at > 30_000)
        if (stale) {
          rmSync(lockPath, { force: true })
          continue
        }
      } catch {
        rmSync(lockPath, { force: true })
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error('等待其他 podpost panel 启动锁超时')
      }
      await new Promise(resolve => setTimeout(resolve, 60))
    }
  }

  try {
    return await fn()
  } finally {
    rmSync(lockPath, { force: true })
  }
}
