export const PANEL_PART = 32 * 1024
export const NETWORK_PART = 512 * 1024
export const FILE_LIMIT = 30_000_000
const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/
export const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)

export type AttachmentSpec = { id: string; name: string; mime: string; size: number; hash: string }
export type AttachmentInfo = Omit<AttachmentSpec, 'id'> & { sender: string; recipient: string; message: string; thumb: string }

export function references(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 4 || !value.every(validId)) return
  return new Set(value).size === value.length ? value : undefined
}

export function validSpec(file: AttachmentSpec): boolean {
  return !!file && validId(file.id) && typeof file.name === 'string' && !!file.name &&
    new TextEncoder().encode(file.name).length <= 180 && !/[\\/\u0000-\u001f\u007f]/.test(file.name) &&
    typeof file.mime === 'string' && MIME_RE.test(file.mime) &&
    Number.isInteger(file.size) && file.size > 0 &&
    file.size <= FILE_LIMIT && /^[a-f0-9]{64}$/.test(file.hash)
}
