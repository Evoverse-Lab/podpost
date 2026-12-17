// Small helpers shared by the worker modules.

/** A coded error the panel surfaces verbatim. */
export function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

export function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function parseTime(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) return parsed
  }
  return Date.now()
}
