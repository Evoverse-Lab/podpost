// From the repo root, with esbuild and puppeteer-core installed:
// node --test verification/chat-paste.browser.cjs (CHROME_BIN can select a Chromium executable).
const { before, after, beforeEach, test } = require('node:test')
const assert = require('node:assert/strict')
const { resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { build } = require('esbuild')
const puppeteer = require('puppeteer-core')

const paths = ['docs/screenshots/en/02-messages-light.png', 'docs/screenshots/en/03-group-chat-dark.png', 'README.md']
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
let browser, page, panel

before(async () => {
  const bundle = await build({ stdin: { contents: `
    import { threadView } from './src/panel/views/chat'
    import { DeskState } from './src/panel/state/core'
    import { STYLES } from './src/panel/styles'
    const style = document.createElement('style')
    style.textContent = STYLES
    document.head.append(style)
    const store = new DeskState({ async request(name, input) {
      if (name === 'message.send') window.sent = input
      else if (name !== 'attachment.stage') throw Error(name)
    } }, () => document.body.replaceChildren(threadView(ctx, '附件验收')))
    const ctx = { store, toast: (...args) => store.ui.toast(...args) }
    store.update(s => { s.ws = 'connected'; s.username = '验收'; s.hasToken = true })
    window.store = store
  `, resolveDir: process.cwd() }, bundle: true, write: false })
  panel = bundle.outputFiles[0].text
  browser = await puppeteer.launch(process.env.CHROME_BIN
    ? { executablePath: process.env.CHROME_BIN }
    : { channel: 'chrome' })
  page = await browser.newPage()
  await page.setViewport({ width: 430, height: 400, deviceScaleFactor: 2 })
})

after(async () => { await browser?.close() })

beforeEach(async () => {
  await page.goto(pathToFileURL(resolve('README.md')).href)
  await page.setContent('<!DOCTYPE html><body class="desk"><input type="file" multiple>')
  await (await page.$('input')).uploadFile(...paths.map(path => resolve(path)))
  await page.evaluate(() => { window.samples = Array.from(document.querySelector('input').files) })
  await page.addScriptTag({ content: panel })
})

// Use native FileLists and DataTransferItemLists. Mask one view to exercise hosts
// that expose files through only the other, while dispatching a real ClipboardEvent.
async function paste(source, entries, text = '') {
  return page.evaluate(({ source, entries, text }) => {
    const data = new DataTransfer()
    for (const { index, name, type, length } of entries) {
      const sample = samples[index]
      data.items.add(new File([sample.slice(0, length ?? sample.size)], name ?? sample.name, { type: type ?? sample.type }))
    }
    if (text) data.setData('text/plain', text)
    const empty = new DataTransfer()
    if (source === 'items') Object.defineProperty(data, 'files', { value: empty.files })
    if (source === 'files') Object.defineProperty(data, 'items', { value: empty.items })
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
    document.querySelector('textarea').dispatchEvent(event)
    return event.defaultPrevented
  }, { source, entries, text })
}

async function ready(count) {
  await page.waitForFunction(n => document.querySelectorAll('.attachment-draft').length === n &&
    !document.querySelector('.send').disabled, {}, count)
}

async function send() {
  await page.focus('textarea')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => window.sent)
  return page.evaluate(() => sent)
}

test('items-only paste shows both thumbnails, names an unnamed PNG and sends both originals in order', async () => {
  assert.ok(await paste('items', [{ index: 0, name: '' }, { index: 1 }]))
  await ready(2)
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.attachment-draft img'))
    .filter(img => img.complete && img.naturalWidth > 0).length === 2)
  if (process.env.PASTE_SCREENSHOT) await page.screenshot({ path: process.env.PASTE_SCREENSHOT })
  const message = await send()
  assert.equal(message.text, '')
  assert.match(message.files[0].name, /^粘贴-\d+\.png$/)
  assert.deepEqual(message.files.map(file => file.hash), paths.slice(0, 2).map(hash))
  assert.equal(message.files[0].mime, 'image/png')
})

test('files-only paste replaces selected text and sends the image with the edited caption', async () => {
  await page.type('textarea', 'A---Z')
  await page.$eval('textarea', el => el.setSelectionRange(1, 4))
  assert.ok(await paste('files', [{ index: 0 }], '附图'))
  await ready(1)
  assert.equal(await page.$eval('textarea', el => el.value), 'A附图Z')
  const message = await send()
  assert.equal(message.text, 'A附图Z')
  assert.deepEqual(message.files.map(file => file.hash), [hash(paths[0])])
})

test('paste, drop and picker append in gesture order, including an ordinary non-image clipboard file', async () => {
  await paste('both', [{ index: 0 }, { index: 2 }])
  await page.evaluate(() => {
    const drop = new DataTransfer()
    drop.items.add(samples[1])
    document.querySelector('.thread').dispatchEvent(new DragEvent('drop', { dataTransfer: drop, cancelable: true }))
    const selection = new DataTransfer()
    selection.items.add(samples[0])
    const picker = document.querySelector('input[type=file]')
    picker.files = selection.files
    picker.dispatchEvent(new Event('change'))
  })
  await ready(4)
  const message = await send()
  assert.deepEqual(message.files.map(file => file.hash), [0, 2, 1, 0].map(i => hash(paths[i])))
  assert.equal(message.files[1].name, 'README.md')
})

test('a corrupt image retains its file row, visible preview error and the rest of the batch', async () => {
  await paste('both', [{ index: 0, length: 20 }, { index: 1 }])
  await ready(2)
  assert.match(await page.$eval('.attachment-draft', row => row.textContent), /无法预览/)
  assert.equal(await page.$$eval('.attachment-draft img', images => images.length), 1)
  assert.equal((await send()).files[0].size, 20)
})

test('invalid files surface the validation reason while text-only paste keeps its native behavior', async () => {
  assert.equal(await paste('both', [], '普通文本'), false)
  await paste('items', [{ index: 2, length: 0 }], '保留正文')
  await page.waitForFunction(() => store.s.toast?.text.includes('文件不能为空'))
  assert.equal(await page.$eval('textarea', el => el.value), '保留正文')
  assert.equal(await page.$$eval('.attachment-draft', rows => rows.length), 0)
})

test('file-size and decoded-pixel limits still reject pasted attachments', async () => {
  for (const kind of ['size', 'pixels']) {
    await page.evaluate(async kind => {
      let file
      if (kind === 'size') {
        file = new File([new Uint8Array(30_000_001)], 'over-limit.bin')
      } else {
        const canvas = document.createElement('canvas')
        canvas.width = 6001
        canvas.height = 4000
        const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
        file = new File([png], 'over-limit.png', { type: 'image/png' })
      }
      const data = new DataTransfer()
      data.items.add(file)
      document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, cancelable: true }))
    }, kind)
    await page.waitForFunction(reason => store.s.toast?.text.includes(reason), {}, kind === 'size' ? '30 MB' : '2400 万像素')
    assert.equal(await page.$eval('.send', button => button.disabled), true)
    assert.equal(await page.$$eval('.attachment-draft', rows => rows.length), 0)
  }
})
