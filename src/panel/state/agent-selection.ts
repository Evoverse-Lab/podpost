import type { OrcaAgentsResult, OrcaHost } from '../../protocol'
import type { DeskState, AssignTarget } from './core'

export type AgentScope = Pick<OrcaAgentsResult, 'environment' | 'worktree'>
export function agentScope(worktree: string, host?: OrcaHost): AgentScope {
  return { environment: host?.kind === 'remote' ? host.environment : 'local', worktree }
}

export function workerScope(target?: AssignTarget) {
  if (target?.kind === 'workspace') return agentScope(target.selector, target.host)
  if (target?.kind === 'agent' && !target.handle) return agentScope(target.workspace, target.host)
}

/** A preference belongs to one form. Catalogs belong to the target machine and worktree. */
export class AgentSelection {
  scope?: AgentScope
  private explicit = ''
  constructor(private readonly store: DeskState, previous?: AgentSelection) { this.explicit = previous?.explicit ?? '' }

  get result() { return this.scope && this.store.orca.agentsFor(this.scope) }
  get value() {
    const agents = this.result?.agents ?? []
    return agents.find(agent => agent.id === this.explicit)?.id ?? agents.find(agent => agent.default === true)?.id ?? ''
  }
  select(id: string) {
    this.explicit = id
    this.store.update(() => {})
  }
  use(scope?: AgentScope) {
    this.scope = scope
    return scope ? this.store.orca.loadAgents(scope) : Promise.resolve()
  }
  retry() { if (this.scope) void this.store.orca.loadAgents(this.scope, true) }
}
