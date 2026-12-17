import { assert, test } from 'orca/testing'
import { validSpec, type AttachmentSpec } from './attachment-types'

const HASH = 'a'.repeat(64)
const good: AttachmentSpec = { id: '12345678-1234-1234-1234-123456789abc', name: 'file.zip', mime: 'application/zip', size: 1, hash: HASH }

test('validSpec: accepts common arbitrary types', () => {
  for (const mime of ['application/zip', 'application/octet-stream', 'text/plain', 'text/csv',
    'text/markdown', 'application/json', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'image/gif', 'image/webp', 'image/png', 'image/jpeg', 'application/pdf']) {
    assert(validSpec({ ...good, mime }), `should accept ${mime}`)
  }
})

test('validSpec: accepts lowercase-normalised MIME', () => {
  // mime stored is already lowercased by prepare(); validSpec checks the stored value
  assert(validSpec({ ...good, mime: 'application/zip' }))
})

test('validSpec: rejects MIME that is not format-valid', () => {
  for (const mime of ['', 'application', 'application/', '/zip', 'application/zip/extra',
    'APPLICATION/ZIP', 'application/ zip', 'application/zip zip']) {
    assert(!validSpec({ ...good, mime }), `should reject "${mime}"`)
  }
})

test('validSpec: rejects oversized file', () => {
  assert(!validSpec({ ...good, size: 30_000_001 }))
  assert(validSpec({ ...good, size: 30_000_000 }))
})

test('validSpec: rejects zero or negative size', () => {
  assert(!validSpec({ ...good, size: 0 }))
  assert(!validSpec({ ...good, size: -1 }))
  assert(!validSpec({ ...good, size: 1.5 }))
})

test('validSpec: rejects bad hash', () => {
  assert(!validSpec({ ...good, hash: 'a'.repeat(63) }))
  assert(!validSpec({ ...good, hash: 'a'.repeat(65) }))
  assert(!validSpec({ ...good, hash: 'g'.repeat(64) }))
  assert(!validSpec({ ...good, hash: '' }))
})

test('validSpec: rejects empty or bad file name', () => {
  assert(!validSpec({ ...good, name: '' }))
  assert(!validSpec({ ...good, name: 'bad/name.zip' }))
  assert(!validSpec({ ...good, name: 'bad\\name.zip' }))
  assert(!validSpec({ ...good, name: 'bad\x00name.zip' }))
  assert(!validSpec({ ...good, name: 'bad\x1fname.zip' }))
})

test('validSpec: rejects name exceeding 180 UTF-8 bytes', () => {
  const long = 'あ'.repeat(61)  // 61 × 3 = 183 bytes
  assert(!validSpec({ ...good, name: long }))
  const ok = 'あ'.repeat(60)    // 60 × 3 = 180 bytes
  assert(validSpec({ ...good, name: ok }))
})

test('validSpec: rejects invalid id', () => {
  assert(!validSpec({ ...good, id: 'not-a-uuid' }))
  assert(!validSpec({ ...good, id: '' }))
})
