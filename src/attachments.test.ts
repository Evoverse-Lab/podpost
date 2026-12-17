import { assert, test } from 'orca/testing'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Attachments } from './attachments'

// Exercise the actual filesystem transport using the project's two distinct artwork files.
test('concurrent retries write one intact chunk and conflicting bytes cannot overwrite it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'podpost-stage-'))
  try {
    const source = await readFile(new URL('../docs/brand/podpost-icon.svg', import.meta.url))
    const other = await readFile(new URL('../docs/brand/podpost-logo.svg', import.meta.url))
    const id = randomUUID()
    const input = { id, part: 0, data: source.toString('base64') }
    const stage = new Attachments(root)
    await Promise.all([stage.stage('lin', input), stage.stage('lin', input)])
    await new Attachments(root).stage('lin', input)
    await assert.rejects(stage.stage('lin', { ...input, data: other.toString('base64') }))
    const dir = join(root, 'lin', id)
    assert.deepEqual(await readdir(dir), ['0'])
    assert.ok(source.equals(await readFile(join(dir, '0'))))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the worker keeps the four-file manifest when a fifth file is rejected', async () => {
  const root = await mkdtemp(join(tmpdir(), 'podpost-files-'))
  try {
    const source = await readFile(new URL('../docs/brand/podpost-icon.svg', import.meta.url))
    const hash = createHash('sha256').update(source).digest('hex')
    const files = Array.from({ length: 5 }, () => ({
      id: randomUUID(), name: 'podpost-icon.svg', mime: 'image/svg+xml', size: source.length, hash
    }))
    const message = { id: randomUUID(), from: 'sender', to: 'reader', threadId: 'reader', type: 'text' as const,
      text: '附件', at: Date.now(), read: true, attachments: files.slice(0, 4).map(file => file.id) }
    const worker = new Attachments(root)
    await worker.prepare(message, files.slice(0, 4))
    await assert.rejects(worker.prepare({ ...message, attachments: files.map(file => file.id) }, files), /超过上限/)
    assert.deepEqual(await worker.pending('sender'), [message])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
