// Agent results: wait for the result file, fall back to the terminal tail, return it once with deterministic UUIDv5.
import { access, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { handoffDeliveryId, taskResultId } from './idempotency'
import type { OrcaHandoff, PrivateTask, ReviewDraft } from './protocol'
import { normalizeCard, WorkStore } from './work-store'
import type { ChatService } from './chat'

/** ANSI CSI/OSC sequences and lone escapes, which `terminal.read` can still carry. */
const ANSI_SEQUENCE = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\)|[@-_])/g
/** A line with no words: a bare shell prompt, a rule, or a spinner. */
const PROMPT_LINE = /^[\s─-╿❯›>$#%λ·•❯›]*$/

/** Cleans a terminal tail into result text, or '' when it holds nothing substantial. */
export function terminalText(lines: string[]): string {
  const text = lines.join('\n').replace(ANSI_SEQUENCE, '').replace(/\r\n?/g, '\n').trim()
  const kept = text.split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.trim() !== '' && !PROMPT_LINE.test(line))
  const tail = kept.join('\n').trim()
  return /[\p{L}\p{N}]/u.test(tail) ? tail : ''
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false)

export type TaskDeps = {
  work: WorkStore
  chat: ChatService
  me: () => string | null
  notify: (title: string, body?: string, thread?: string) => Promise<void>
  /** The agent terminal's last lines, as raw terminal output. */
  deliverRoom?: (owner: string, handoff: OrcaHandoff) => Promise<void>
  readTerminal: (terminalId: string) => Promise<string[]>
  log: (message: string) => void
  resultWaitMs: number
  resultPollMs: number
}

export class TaskRunner {
  /** terminalIds whose result is being handled right now: overlapping events must not double-send. */
  private readonly inFlight = new Set<string>()

  constructor(private readonly deps: TaskDeps) {}

  /** agent.status.changed: append a system line to the thread that launched the agent. */
  async onStatus(event: {
    terminalId?: string
    title?: string
    state: string
    mainAgent?: { outcome?: string }
  }): Promise<void> {
    if (!event.terminalId) return
    const task = await this.deps.work.status(event.terminalId, event.mainAgent?.outcome ?? event.state)
    if (!task || task.resultHandled || event.state !== 'done') return
    const outcome = event.mainAgent?.outcome
    const failed = !!outcome && outcome !== 'success' && outcome !== 'unconfirmed'
    await this.processResult(task, undefined, failed)
  }

  /** Waits for the agent's result and sends it back (or drafts it) exactly once. The agent
   *  can write its file a moment after `done`, so a missing file is only decided after the
   *  wait; overlapping events share one run. */
  private async processResult(task: PrivateTask, waitMs = this.deps.resultWaitMs, failed = false): Promise<void> {
    if (this.inFlight.has(task.terminalId)) return
    this.inFlight.add(task.terminalId)
    try {
      await this.handleResult(task, waitMs, failed)
    } finally {
      this.inFlight.delete(task.terminalId)
    }
  }

  private async handleResult(task: PrivateTask, waitMs: number, failed: boolean): Promise<void> {
    if (!task.taskId || !task.workspacePath) return
    const file = join(task.workspacePath, '.ctx-desk', `result-${task.taskId}.md`)
    const read = await this.waitForResult(file, waitMs)
    // A renamed file means a previous run already handled it: just mark the task.
    if (read.renamed) {
      await this.deps.work.handled(task.terminalId)
      return
    }
    const fromFile = read.content !== ''
    // No file: the agent's terminal tail is the only real content left; if that is empty
    // too, tell the thread once and leave the task for a later compensation pass.
    const content = fromFile ? read.content : await this.captureTerminal(task)
    if (!content) {
      // A failed run with nothing real to return stays local: never invent a result.
      if (!failed) await this.reportMissing(task)
      return
    }
    await this.deliverResult(task, content, fromFile ? 'file' : 'terminal', failed)
  }

  /** Polls for the result file until `waitMs` runs out; `renamed` when a past run sent it. */
  private async waitForResult(file: string, waitMs: number): Promise<{ content: string; renamed: boolean }> {
    const sent = `${file}.sent.md`
    const deadline = Date.now() + waitMs
    for (;;) {
      if (await exists(sent)) return { content: '', renamed: true }
      const content = await this.readResult(file)
      if (content) return { content, renamed: false }
      const left = deadline - Date.now()
      if (left <= 0) return { content: '', renamed: false }
      await sleep(Math.min(this.deps.resultPollMs, left))
    }
  }

  /** The result file's trimmed text, or '' while it does not exist yet. */
  private async readResult(file: string): Promise<string> {
    try {
      return (await readFile(file, 'utf8')).trim()
    } catch {
      // No result file yet: never fake one.
      return ''
    }
  }

  /** The agent terminal's last lines, cleaned; '' when unreadable or nothing substantial. */
  private async captureTerminal(task: PrivateTask): Promise<string> {
    try {
      return terminalText(await this.deps.readTerminal(task.terminalId))
    } catch (error) {
      this.deps.log(`terminal.read for ${task.terminalId} failed: ${String(error)}`)
      return ''
    }
  }

  /** Sends (or drafts) one real result, naming its source; a file capture is archived. */
  private async deliverResult(task: PrivateTask, content: string, source: 'file' | 'terminal', failed = false): Promise<void> {
    const fromTerminal = source === 'terminal'
    const card = normalizeCard({
      kind: 'info',
      title: `Re: ${task.cardTitle ?? '任务结果'}${fromTerminal ? '（终端捕获）' : ''}${failed ? '（未完成）' : ''}`,
      content,
      tags: [
        'agent-result',
        ...(task.cardId ? [`re:${task.cardId}`] : []),
        ...(fromTerminal ? ['terminal-capture'] : []),
        ...(failed ? ['agent-result-failed'] : [])
      ]
    })
    const deliveryId = taskResultId(task.taskId!)
    await this.sendBack(task.autoSend !== false, {
      id: `result-${task.taskId}`,
      version: 1,
      owner: task.owner,
      to: task.threadId,
      agent: task.agent,
      request: task.prompt,
      terminalId: task.terminalId,
      at: Date.now(),
      card
    }, fromTerminal
      ? { sent: `结果文件未生成，已用终端输出发回给 ${task.threadId}（终端捕获）`, drafted: 'agent 已完成，结果（终端捕获）已放入待审批' }
      : { sent: `已自动发回给 ${task.threadId}`, drafted: 'agent 已完成，结果已放入待审批' }, deliveryId, task.cardId)
    if (fromTerminal) {
      // There is no file to archive: the terminal kept the only copy.
    } else {
      const file = join(task.workspacePath!, '.ctx-desk', `result-${task.taskId!}.md`)
      try {
        await rename(file, `${file}.sent.md`)
      } catch (error) {
        this.deps.log(`rename result file failed: ${String(error)}`)
      }
    }
    await this.deps.work.handled(task.terminalId)
  }

  /** The shared result-return path: send the card to the colleague with deterministic id, or file it in 待审批. */
  private async sendBack(
    autoSend: boolean,
    draft: ReviewDraft,
    lines: { sent: string; drafted: string },
    deliveryId: string,
    sourceId?: string,
    incomingCard?: boolean
  ): Promise<void> {
    if (autoSend) {
      await this.deps.chat.sendMessage(
        { id: deliveryId, to: draft.to, card: draft.card },
        { owner: draft.owner, sourceId, incomingCard, deliveryLine: lines.sent }
      )
    } else {
      await this.deps.work.addDraft(draft)
      await this.deps.chat.systemLine(draft.to, lines.drafted)
    }
  }

  private buildHandoffDraft(owner: string, handoff: OrcaHandoff, peer: string, failureNote?: string): {
    draft: ReviewDraft
    agent: string
    sourceId?: string
  } {
    const sourceId = handoff.kbSource ? undefined : handoff.cardId
    const target = handoff.target
    const agent = target.kind === 'bot' ? `bot:${target.bot}` : target.agent
    const failed = handoff.state === 'failed'
    const draft: ReviewDraft = {
      id: `handoff-${handoff.id}`,
      version: 1,
      owner,
      to: peer,
      agent,
      request: handoff.cardTitle,
      terminalId: handoff.ref,
      at: Date.now(),
      card: normalizeCard({
        kind: 'info',
        title: `Re: ${handoff.cardTitle}${failed ? '（未完成）' : ''}`,
        content: handoff.result ?? '',
        tags: [
          'agent-result',
          target.kind === 'bot' ? 'orca-bot' : target.kind === 'agent' ? 'orca-agent' : 'orca-worker',
          ...(failed ? ['handoff-failed'] : []),
          ...(failureNote ? ['auto-return-failed'] : []),
          ...(sourceId ? [`re:${sourceId}`] : [])
        ]
      }),
      ...(failureNote
        ? { failureKind: 'other' as const, failureError: failureNote }
        : failed && handoff.failureKind && handoff.failureKind !== 'other'
          ? { failureKind: handoff.failureKind, ...(handoff.error ? { failureError: handoff.error } : {}) }
          : {})
    }
    return { draft, agent, sourceId }
  }

  /** A bot reply or worker result returns through the same path; only real text reaches here. */
  async deliverHandoff(owner: string, handoff: OrcaHandoff, incomingCard?: boolean, deliveryId?: string): Promise<void> {
    if (handoff.roomId) {
      if (!this.deps.deliverRoom) throw new Error('群回信服务未就绪')
      return this.deps.deliverRoom(owner, handoff)
    }
    const peer = handoff.kbSource ? handoff.replyToPeer : handoff.threadId
    if (!peer) return
    const { draft, agent, sourceId } = this.buildHandoffDraft(owner, handoff, peer)
    const id = deliveryId ?? handoffDeliveryId(handoff.id)
    await this.sendBack(
      handoff.autoSend,
      draft,
      { sent: `${agent} 的结果已自动发回给 ${peer}`, drafted: `${agent} 的结果已放入待审批` },
      id,
      sourceId,
      incomingCard
    )
  }

  /** Fallback after 5 failed auto-return attempts: moves result to 待审批 and stops background retries. */
  async draftFailedHandoff(owner: string, handoff: OrcaHandoff, reason: string): Promise<void> {
    if (handoff.roomId) return
    const peer = handoff.kbSource ? handoff.replyToPeer : handoff.threadId
    if (!peer || !handoff.result) return
    const { draft, agent } = this.buildHandoffDraft(owner, handoff, peer, `自动回传连续失败：${reason}`)
    await this.deps.work.addDraft(draft)
    await this.deps.chat.systemLine(peer, `${agent} 的自动回传连续失败，已停止后台重试并转为待审批草稿`)
  }

  /** Tells the thread once that no result was found, leaving `resultHandled` false so a
   *  later compensation pass can still send a file that shows up late. */
  private async reportMissing(task: PrivateTask): Promise<void> {
    if (!(await this.deps.work.noteMissing(task.taskId!))) return
    await this.deps.chat.systemLine(task.threadId, 'agent 已完成，但未找到结果文件，请到工作区查看')
    await this.deps.notify(`${task.threadId} 的任务已完成`, '未找到结果文件，请到工作区查看', task.threadId)
  }

  /** After a restart: finish result handling for tasks that completed while away. The file
   *  has had its wait by now, so a compensation pass looks once and never blocks start-up. */
  async compensate(): Promise<void> {
    const me = this.deps.me()
    if (!me) return
    const { tasks } = await this.deps.work.list(me)
    const failedStates = new Set(['failure', 'interruption', 'cancellation', 'superseded'])
    for (const task of tasks) {
      const failed = failedStates.has(task.state)
      if (!failed && task.state !== 'done' && task.state !== 'success') continue
      if (task.resultHandled || !task.taskId || !task.workspacePath) continue
      await this.processResult(task, 0, failed).catch(error => this.deps.log(`compensate ${task.taskId}: ${String(error)}`))
    }
  }
}
