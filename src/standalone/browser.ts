// Safe, shell-free cross-platform browser opener restricted strictly to local loopback URLs.
import { spawn } from 'node:child_process'

export type BrowserSpawn = (command: string, args: readonly string[]) => Promise<boolean>

const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}(?:\/[^\s]*)?$/

export function browserOpenCommand(url: string, platform: NodeJS.Platform = process.platform): { command: string; args: string[] } | null {
  if (!LOOPBACK_URL.test(url)) return null
  if (platform === 'darwin') return { command: 'open', args: [url] }
  if (platform === 'win32') return { command: 'rundll32', args: ['url.dll,FileProtocolHandler', url] }
  if (platform === 'linux') return { command: 'xdg-open', args: [url] }
  return null
}

const defaultSpawn: BrowserSpawn = (command, args) =>
  new Promise((resolve) => {
    try {
      const child = spawn(command, [...args], {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: true
      })
      child.once('error', () => resolve(false))
      child.unref()
      resolve(true)
    } catch {
      resolve(false)
    }
  })

export async function openInBrowser(
  url: string,
  options: { platform?: NodeJS.Platform; spawnImpl?: BrowserSpawn } = {}
): Promise<boolean> {
  const plan = browserOpenCommand(url, options.platform ?? process.platform)
  if (!plan) return false
  return (options.spawnImpl ?? defaultSpawn)(plan.command, plan.args)
}
