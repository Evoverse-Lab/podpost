// System notification commands as argument arrays: never through a shell, so a
// message body can hold quotes, backslashes or Chinese without becoming code.
import { spawn } from 'node:child_process'

/** Runs one system command to completion; a missing binary or a non-zero exit rejects. */
export type NativeSpawn = (command: string, args: readonly string[]) => Promise<void>

export const spawnNative: NativeSpawn = (command, args) =>
  new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, [...args], { stdio: 'ignore' })
    } catch (error) {
      reject(error)
      return
    }
    child.once('error', reject)
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`))))
  })

/** Control characters the notification text cannot carry: everything but a line break. */
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g

/** One AppleScript string literal: backslash, quote and line break escaped, controls dropped. */
export function appleScriptLiteral(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r\n?|\n/g, '\\n')
    .replace(CONTROL, '')
  return `"${escaped}"`
}

/** Text for an argv argument: line breaks kept, other control characters dropped. */
export function plainText(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(CONTROL, '')
}

export type NativePlan = { command: string; args: string[] }

/** The system command for one notification, or null where Orca's own is the only one. */
export class NativeNotifier {
  constructor(
    private readonly run: NativeSpawn,
    private readonly platform: NodeJS.Platform
  ) {}

  plan(title: string, body: string): NativePlan | null {
    if (this.platform === 'darwin') {
      const script = `display notification ${appleScriptLiteral(body)} with title ${appleScriptLiteral(title)} sound name "Ping"`
      return { command: 'osascript', args: ['-e', script] }
    }
    if (this.platform === 'linux') {
      // `--` keeps a title or body that starts with `-` from parsing as an option.
      return { command: 'notify-send', args: ['-a', 'Podpost', '-u', 'normal', '--', plainText(title), plainText(body)] }
    }
    return null
  }

  /** Unsupported platforms resolve silently: the Orca notification already ran. */
  async show(title: string, body: string): Promise<void> {
    const plan = this.plan(title, body)
    if (plan) await this.run(plan.command, plan.args)
  }
}
