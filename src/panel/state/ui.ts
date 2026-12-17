// Global UI state: the toast, the confirmation dialog and the avatar cache. Every page
// can ask for one without owning it.
import type { Dialog, DialogField } from './core'
import { problem } from '../bridge'
import type { DeskState } from './core'

export class UiStore {
  menu = ''
  reviewing = false
  private toastId = 0
  private toastTimer: ReturnType<typeof setTimeout> | null = null
  private avatarLoading = new Set<string>()

  constructor(private readonly core: DeskState) {}

  ensureAvatars(names: string[]): void {
    for (const name of names) {
      if (!name || name in this.core.s.avatars || this.avatarLoading.has(name)) continue
      this.avatarLoading.add(name)
      void this.core.request<{ dataUrl: string | null }>('avatar.get', { name }, 15000)
        .then((answer) => {
          this.core.update((s) => { s.avatars = { ...s.avatars, [name]: answer?.dataUrl ?? null } })
        })
        .catch(() => { this.core.update((s) => { s.avatars = { ...s.avatars, [name]: null } }) })
        .finally(() => this.avatarLoading.delete(name))
    }
  }

  toast(text: string, tone: 'ok' | 'error' = 'ok', undo?: () => void): void {
    if (this.toastTimer) clearTimeout(this.toastTimer)
    const id = ++this.toastId
    this.core.update((s) => {
      s.toast = { id, text, tone, undo }
    })
    this.toastTimer = setTimeout(() => {
      if (this.core.s.toast?.id === id) this.core.update((s) => { s.toast = null })
    }, undo ? 5000 : 3600)
  }

  ask(options: Pick<Dialog, 'agents' | 'onWorkspace'> & {
    roomId?: string
    title: string
    body: string
    note?: string
    confirmLabel: string
    secondaryLabel?: string
    tone?: 'primary' | 'danger'
    fields?: DialogField[]
    toggle?: { label: string; checked: boolean }
    run(): Promise<void>
    runSecondary?: () => Promise<void>
    onError?: (error: unknown) => void
  }): void {
    this.core.update((s) => {
      s.dialog = {
        agents: options.agents, onWorkspace: options.onWorkspace,
        roomId: options.roomId,
        title: options.title,
        body: options.body,
        ...(options.note ? { note: options.note } : {}),
        confirmLabel: options.confirmLabel,
        ...(options.secondaryLabel ? { secondaryLabel: options.secondaryLabel } : {}),
        tone: options.tone ?? 'primary',
        ...(options.fields ? { fields: options.fields } : {}),
        ...(options.toggle ? { toggle: { ...options.toggle } } : {}),
        busy: false,
        error: '',
        run: options.run,
        ...(options.runSecondary ? { runSecondary: options.runSecondary } : {}),
        ...(options.onError ? { onError: options.onError } : {})
      }
    })
  }

  closeDialog(): void {
    const dialog = this.core.s.dialog
    if (!dialog || dialog.busy) return
    this.core.update((s) => { s.dialog = null })
  }

  setDialogField(key: string, value: string): void {
    const dialog = this.core.s.dialog
    if (!dialog?.fields) return
    if (key === 'workspace') dialog.onWorkspace?.(value)
    const fields = dialog.fields.map((field) => (field.key === key ? { ...field, value } : field))
    this.core.update((s) => { if (s.dialog) s.dialog = { ...s.dialog, fields } }, key === 'mode' || key === 'workspace')
  }

  setDialogToggle(checked: boolean): void {
    const dialog = this.core.s.dialog
    if (!dialog?.toggle) return
    this.core.update((s) => { if (s.dialog?.toggle) s.dialog = { ...s.dialog, toggle: { ...s.dialog.toggle, checked } } }, false)
  }

  async confirmDialog(secondary = false): Promise<void> {
    const dialog = this.core.s.dialog
    if (!dialog || dialog.busy || (!secondary && dialog.agents && !dialog.agents.value)) return
    const action = secondary && dialog.runSecondary ? dialog.runSecondary : dialog.run
    this.core.update((s) => { if (s.dialog) s.dialog = { ...s.dialog, busy: true, error: '' } })
    try {
      await action()
      if (this.core.s.dialog?.run === dialog.run) this.core.update((s) => { s.dialog = null })
    } catch (error) {
      // The handler may replace this dialog with the fallback action; the reason stays
      // visible under it.
      this.core.s.dialog?.onError?.(error)
      this.core.update((s) => {
        if (s.dialog) s.dialog = { ...s.dialog, busy: false, error: problem(error) }
      })
    }
  }
}
