// Typed access to the frame bridge Orca injects as `window.orca`. The panel never
// imports the `orca` package: the HTML frame provides the global before the entry runs.
export type Disposable = { dispose(): void }

export type RequestOptions = { timeoutMs?: number; signal?: AbortSignal }

export type PluginBridge = {
  request(name: string, input?: unknown, options?: RequestOptions): Promise<unknown>
  on(name: string, handler: (payload: never) => void): Disposable
}

export type FrameApi = {
  readonly plugin: PluginBridge
  on(name: string, handler: (payload: never) => void): Disposable
  readonly files?: { saveAs(options: { suggestedName: string; mimeType: string; data: ArrayBuffer }): Promise<{status: string}> }
  readonly locale?: string
  readonly host?: { call(name: string, params?: unknown): Promise<unknown> }
}

/** The frame bridge, or null when the page was opened outside Orca. */
export function frameApi(): FrameApi | null {
  const candidate = (window as unknown as { orca?: Partial<FrameApi> }).orca
  if (!candidate || !candidate.plugin) return null
  return candidate as FrameApi
}

/** The message a rejected host or worker call carries. */
export function problem(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && 'message' in error) return String((error as { message: unknown }).message)
  return String(error)
}

/** Plain JSON for the host: an `undefined` member is not a JSON value, and the frame
 *  bridge rejects the whole request or answer that carries one. */
export function withoutUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => withoutUndefined(item)) as T
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value
  const plain: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item !== undefined) plain[key] = withoutUndefined(item)
  }
  return plain as T
}
