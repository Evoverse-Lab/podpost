// Types shared by the app shell and its views. No runtime code: views import this
// with `import type`, so the module graph stays a tree.
import type { OrcaBotNode, PublicTarget, SharedCard } from '../protocol'
import type { DragController } from './drag'
import type { DeskState } from './state'
import type { WorkspaceEntry } from './tree'

/** What a card drag carries from its source to a drop target. */
export type DragCard = {
  card: SharedCard
  /** The chat message the card came from, when it is a thread card. */
  messageId?: string
  /** The colleague thread the card belongs to. */
  threadId: string
}

export type DropTarget =
  | { kind: 'room'; roomId: string }
  | { kind: 'peer'; peer: string }
  /** Index into the rendered hierarchy's agent list; only rows with a terminal. */
  | { kind: 'agent'; index: number }
  /** Index into the rendered hierarchy's bot list. */
  | { kind: 'bot'; index: number }
  /** Index into the rendered hierarchy's workspace list. */
  | { kind: 'workspace'; index: number }
  | { kind: 'new-agent' }
  /** The open thread itself: dropping here sends to the colleague being read. */
  | { kind: 'chat'; peer: string }
  /** A page header's back button: holding or releasing here navigates, never drops. */
  | { kind: 'nav'; nav: 'back' }

export interface AppContext {
  readonly store: DeskState
  readonly drag: DragController
  /** Shows a short-lived message at the bottom of the panel. */
  toast(text: string, tone?: 'ok' | 'error'): void
  /** Redraws the panel from the store's current state. */
  render(): void
  /** Opens a card to a colleague after the person confirms. */
  confirmSendCard(payload: DragCard, peer: string): void
  /** Opens http(s) links through Orca instead of navigating the frame. */
  openLink(url: string): void
  /** Confirms handing a card to one bot from the hierarchy. */
  confirmBotHandoff(payload: DragCard, bot: OrcaBotNode): void
  /** Confirms starting an orchestration worker on one workspace. */
  confirmWorkerStart(payload: DragCard, entry: WorkspaceEntry): void
  /** Confirms typing a card into one live terminal (the fallback path). */
  confirmCardToTerminal(payload: DragCard, terminalId: string, label: string, target?: PublicTarget): void
  /** Asks for a workspace and agent type, then starts a worker there. */
  openWorkerPicker(payload: DragCard): void
}
