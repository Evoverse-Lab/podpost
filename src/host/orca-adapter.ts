// Orca HostAdapter: wraps OrcaBridge and OrcaAgents behind the universal HostAdapter
// interface with zero behavioral change for the Orca plugin runtime.
import type { OrcaBridge } from '../orca-bridge'
import type { OrcaAgents } from '../orca-agents'
import type { OrcaAgentsResult, OrcaHandoff, OrcaHost, OrcaSettings, OrcaTree } from '../protocol'
import {
  normalizeHostHandoffInput,
  type HostAdapter,
  type HostAgentsQuery,
  type HostCapabilities,
  type HostHandoffAgentInput,
  type HostHandoffBotInput,
  type HostStartWorkerInput,
  type HostTerminalSendInput
} from './types'

export type OrcaAdapterDeps = {
  bridge: OrcaBridge
  agents: OrcaAgents
  sendTerminalText?: (input: { terminalId: string; text: string; enter: boolean }) => Promise<{ accepted: boolean }>
}

export class OrcaAdapter implements HostAdapter {
  readonly id = 'orca'
  readonly kind = 'orca' as const
  readonly displayName = 'Orca'
  readonly capabilities: HostCapabilities = {
    bots: true,
    sessions: true,
    newSession: true,
    terminalTyping: true,
    settings: true,
    remoteHosts: true
  }

  readonly bridge: OrcaBridge
  readonly agents: OrcaAgents
  private readonly sendTerminalText?: OrcaAdapterDeps['sendTerminalText']

  constructor(deps: OrcaAdapterDeps) {
    this.bridge = deps.bridge
    this.agents = deps.agents
    this.sendTerminalText = deps.sendTerminalText
  }

  start(): void {
    this.bridge.start()
  }

  stop(): void {
    this.bridge.stop()
  }

  async isAvailable(): Promise<boolean> {
    try {
      const info = await this.bridge.settings()
      return info.cli.found
    } catch {
      return false
    }
  }

  tree(refresh = false): Promise<OrcaTree> {
    return this.bridge.tree(refresh)
  }

  installedAgents(input: HostAgentsQuery = {}): Promise<OrcaAgentsResult> {
    return this.agents.get(input)
  }

  canHandoff(): Promise<{ ok: boolean; reason?: string }> {
    return this.bridge.canHandoff()
  }

  handoffs(): Promise<OrcaHandoff[]> {
    return this.bridge.handoffs()
  }

  handoffBot(input: HostHandoffBotInput): Promise<OrcaHandoff> {
    return this.bridge.handoffBot(normalizeHostHandoffInput(input))
  }

  handoffAgent(input: HostHandoffAgentInput): Promise<OrcaHandoff> {
    return this.bridge.handoffAgent(normalizeHostHandoffInput(input))
  }

  startWorker(input: HostStartWorkerInput): Promise<OrcaHandoff> {
    return this.bridge.startWorker(normalizeHostHandoffInput(input))
  }

  async sendToTerminal(input: HostTerminalSendInput): Promise<{ accepted: boolean }> {
    if (!this.sendTerminalText) return { accepted: false }
    return this.sendTerminalText({
      terminalId: input.terminalId,
      text: input.text,
      enter: input.enter === true
    })
  }

  noteStatus(terminalId?: string): void {
    this.bridge.noteStatus(terminalId)
  }

  settings(): Promise<OrcaSettings> {
    return this.bridge.settings()
  }

  saveSettings(input: { workspace?: string; bin?: string }): Promise<{ ok: true }> {
    return this.bridge.saveSettings(input)
  }

  testCli(): Promise<{ ok: boolean; command: string; output: string }> {
    return this.bridge.testCli()
  }

  ownsHandle(handle: string): boolean {
    return /^(orca_session_id:|term_)/.test(handle)
  }

  ownsWorkspace(selector: string): boolean {
    return selector.startsWith('id:')
  }

  ownsBot(_botName: string, host: OrcaHost): boolean {
    return host.kind === 'remote' || host.kind === 'local'
  }
}
