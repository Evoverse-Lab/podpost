// Deterministic RFC 4122 UUIDv5 helpers for end-to-end idempotent message delivery.
// Zero third-party dependencies: uses Node's built-in crypto SHA-1.
import { createHash } from 'node:crypto'

/** Fixed Podpost UUIDv5 namespace (valid RFC 4122 v4 UUID). */
export const PODPOST_UUID_NAMESPACE = '8b5f5c2e-9a4d-4f6a-8c3e-2e7b1d9a4c60'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function uuidToBytes(uuid: string): Buffer {
  if (!UUID_RE.test(uuid)) throw new Error(`Invalid UUID namespace: ${uuid}`)
  return Buffer.from(uuid.replace(/-/g, ''), 'hex')
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes.subarray(0, 16)).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** Generates a standards-compliant lowercase RFC 4122 UUIDv5. */
export function uuidv5(name: string, namespace = PODPOST_UUID_NAMESPACE): string {
  const hash = createHash('sha1')
    .update(uuidToBytes(namespace))
    .update(Buffer.from(name, 'utf8'))
    .digest()
  // Set version 5 (0101) in high nibble of byte 6.
  hash[6] = (hash[6]! & 0x0f) | 0x50
  // Set RFC 4122 variant (10xx) in top two bits of byte 8.
  hash[8] = (hash[8]! & 0x3f) | 0x80
  return bytesToUuid(hash)
}

/** Deterministic lowercase UUID accepted by both DM and Room server validators. */
export function deterministicUuid(scope: string, key: string): string {
  return uuidv5(`${scope}:${key}`)
}

export const handoffDeliveryId = (handoffId: string): string => deterministicUuid('podpost:handoff', handoffId)
export const taskResultId = (taskId: string): string => deterministicUuid('podpost:task-result', taskId)
export const draftDeliveryId = (draftId: string): string => deterministicUuid('podpost:draft', draftId)
export const roomBotReplyId = (roomId: string, triggerId: string): string =>
  deterministicUuid('podpost:room-bot', `${roomId}:${triggerId}`)
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_RE.test(value)
