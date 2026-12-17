import type { PluginRequestInput } from 'orca'
import type { OrcaCli } from './orca-bridge'
import type { OrcaAgentsResult, OrcaInstalledAgent } from './protocol'

const TTL_MS = 60_000

function installedAgents(rows: unknown): OrcaInstalledAgent[] {
  if (!Array.isArray(rows)) throw new Error('Orca 返回的已安装 Agent 列表格式无效')
  return rows.map(row => {
    if (typeof row?.id !== 'string' || !row.id.trim() || typeof row.name !== 'string' || !row.name.trim()) {
      throw new Error('Orca 返回的 Agent 缺少 ID 或名称')
    }
    return { id: row.id.trim(), name: row.name.trim(), ...(row.default === true ? { default: true } : {}) }
  })
}

export class OrcaAgents {
  private readonly cache = new Map<string, { result: OrcaAgentsResult; expires: number }>()
  private readonly pending = new Map<string, Promise<OrcaAgentsResult>>()

  constructor(private readonly run: OrcaCli['run'], private readonly now: () => number = Date.now) {}

  get(input: PluginRequestInput<'orca.agents'> = {}): Promise<OrcaAgentsResult> {
    const environment = input.environment?.trim() || 'local'
    const worktree = input.worktree?.trim()
    const key = JSON.stringify([environment, worktree || ''])
    const pending = this.pending.get(key)
    if (pending) return pending
    const cached = this.cache.get(key)
    if (!input.force && cached && this.now() < cached.expires) return Promise.resolve(cached.result)

    const target = { environment, ...(worktree ? { worktree } : {}) }
    const refresh = this.load(target, key).finally(() => this.pending.delete(key))
    this.pending.set(key, refresh)
    return refresh
  }

  private async load(target: Pick<OrcaAgentsResult, 'environment' | 'worktree'>, key: string): Promise<OrcaAgentsResult> {
    try {
      const args = ['agent', 'installed', '--environment', target.environment]
      if (target.worktree) args.push('--worktree', target.worktree)
      const doc = await this.run(args, { remote: target.environment !== 'local' })
      const result = { ...target, agents: installedAgents(doc.agents) }
      this.cache.set(key, { result, expires: this.now() + TTL_MS })
      return result
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause)
      const cached = this.cache.get(key)
      if (!cached) return { ...target, agents: [], error }
      cached.expires = 0
      return { ...cached.result, stale: true, error }
    }
  }
}
