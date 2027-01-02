import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { decodePDFRawStream, degrees, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream, PDFTextField, rgb, StandardFonts, TextAlignment } from '@cantoo/pdf-lib'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { createSelfSignedCertificate, createSessionId, normalizePdf, signPdf } from '../../src/lib/sign'
import { bytesOf, catalog, content, field, makeSigner, seal, signatureDict, signedObjects, update } from '../helpers/forge'
import { checkSignedPdf, outDir } from '../helpers/pdftools'

// The app itself, as built for production: opening a PDF, reading it, and finding it again on Home.

let problems: string[]
test.beforeEach(({ page }) => {
  problems = []
  page.on('pageerror', (error) => problems.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') problems.push(message.text())
  })
  page.on('request', (request) => {
    if (!/^(blob:)?http:\/\/localhost:5198\//.test(request.url())) problems.push(`a request to ${request.url()}`)
  })
})
test.afterEach(() => expect(problems).toEqual([]))

async function pdf(pages = 3) {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  for (let number = 1; number <= pages; number++) {
    doc.addPage([612, 792]).drawText(`Page ${number}`, { x: 72, y: 700, size: 24, font })
  }
  return Buffer.from(await doc.save())
}

const file = (name: string, buffer: Buffer) => ({ name, mimeType: 'application/pdf', buffer })
/** By Home's input: the document that was just left has one for pictures. */
const choose = (page: Page, name: string, buffer: Buffer) => page.locator('input[type=file][accept*=pdf]').setInputFiles(file(name, buffer))
const pageOne = (page: Page) => page.locator('canvas[data-page="1"][data-drawn="worker"]')
const card = (page: Page, title: string) => page.getByRole('listitem').filter({ has: page.getByRole('link', { name: title }) })

/** Gives the window a file the way a drop or a paste does. False when the page took it from the browser. */
const give = (page: Page, how: 'drop' | 'paste', name: string, buffer: Buffer) =>
  page.evaluate(
    ([how, name, bytes]) => {
      const data = new DataTransfer()
      data.items.add(new File([new Uint8Array(bytes)], name, { type: 'application/pdf' }))
      const options = { bubbles: true, cancelable: true }
      return document.body.dispatchEvent(
        how === 'drop'
          ? new DragEvent('drop', { ...options, dataTransfer: data })
          : new ClipboardEvent('paste', { ...options, clipboardData: data }),
      )
    },
    [how, name, [...buffer]] as const,
  )

test('opens a PDF, and keeps it in Recent across a reload', async ({ page }) => {
  await page.goto('/')
  await choose(page, 'Lease agreement.pdf', await pdf())
  await expect(pageOne(page)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Lease agreement' })).toBeVisible()
  await expect(page).toHaveTitle('Lease agreement · OpenInk')
  await expect(page.getByText('Page 1 of 3')).toBeVisible()
  // The UI font is in the build: one built with the wrong root left it out, and nothing else failed.
  await expect
    .poll(() => page.evaluate(() => [...document.fonts].some(({ family, status }) => /Geist/.test(family) && status === 'loaded')))
    .toBe(true)

  // A thumbnail goes to its page. Each is drawn: something on it isn't white.
  const strip = page.getByRole('navigation', { name: 'Pages' })
  await expect
    .poll(() =>
      strip.locator('canvas').evaluateAll((canvases) =>
        (canvases as HTMLCanvasElement[]).map((canvas) => {
          // From a copy: Chromium warns when a canvas is read more than once, and this may look again.
          const copy = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d', { willReadFrequently: true })!
          copy.drawImage(canvas, 0, 0)
          const { data } = copy.getImageData(0, 0, canvas.width, canvas.height)
          return canvas.width > 3 && data.some((value, index) => index % 4 === 0 && value > 0 && value < 200)
        }),
      ),
    )
    .toEqual([true, true, true])
  await strip.getByRole('button', { name: 'Page 3' }).click()
  await expect(page.getByText('Page 3 of 3')).toBeVisible()
  await expect(strip.getByRole('button', { name: 'Page 3' })).toHaveAttribute('aria-current', 'page')

  await page.reload() // opened again, from storage this time
  await expect(pageOne(page)).toBeVisible()
  await page.getByRole('link', { name: 'Home' }).click()
  await expect(page).toHaveTitle('OpenInk')
  const recent = card(page, 'Lease agreement')
  await expect(recent.getByText('Draft · just now')).toBeVisible()
  await expect.poll(() => recent.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(200)
  await page.reload()
  await recent.getByRole('link').click()
  await expect(pageOne(page)).toBeVisible()
})

test('opens a dropped PDF and a pasted one', async ({ page }) => {
  for (const how of ['drop', 'paste'] as const) {
    await page.goto('/')
    await give(page, how, `By ${how}.pdf`, await pdf(1))
    await expect(page.getByRole('heading', { name: `By ${how}` })).toBeVisible()
    await expect(pageOne(page)).toBeVisible()
    await page.getByRole('link', { name: 'Home' }).click()
  }
  await expect(page.getByRole('listitem').getByRole('link')).toHaveText(['By paste', 'By drop'])
})

test('says plainly why a file will not open, and then opens a good one', async ({ page }) => {
  await page.goto('/')
  await choose(page, 'notes.pdf', Buffer.from('Just some notes.'))
  await expect(page.getByRole('alert')).toHaveText("That isn't a PDF.")
  await choose(page, 'cut short.pdf', Buffer.from('%PDF-1.7\nand nothing else'))
  await expect(page.getByRole('alert')).toHaveText("This PDF is damaged, so it can't be opened.")
  await choose(page, 'good.pdf', await pdf(1))
  await expect(pageOne(page)).toBeVisible()
})

test('asks for a password until it is right, and again after a reload', async ({ page }) => {
  const locked = readFileSync(fileURLToPath(new URL('../fixtures/encrypted/aes-128.pdf', import.meta.url)))
  const dialog = page.getByRole('dialog', { name: 'This PDF needs a password' })
  const password = dialog.getByLabel('Password')
  await page.goto('/')
  await choose(page, 'Locked.pdf', locked)
  await expect(password).toBeFocused()
  await password.fill('not it')
  await dialog.getByRole('button', { name: 'Open' }).click()
  await expect(dialog.getByRole('alert')).toHaveText("That password didn't work.")
  await expect(password).toBeFocused()
  await password.fill('openink-user')
  await password.press('Enter')
  await expect(pageOne(page)).toBeVisible()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('region', { name: 'Document' })).toBeFocused() // so the keys scroll it

  // Never stored (D32). Cancelling goes back to Home.
  await page.reload()
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(card(page, 'Locked')).toBeVisible()
  await expect(dialog).toBeHidden()

  // Nor is a picture of what it protects: one opened later has its picture by now, and this one doesn't.
  await choose(page, 'Open to all.pdf', await pdf(1))
  await expect(pageOne(page)).toBeVisible()
  const pictures = () =>
    page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const opening = indexedDB.open('openink')
          opening.onsuccess = () => {
            const all = opening.result.transaction('documents').objectStore('documents').getAll()
            all.onsuccess = () => {
              opening.result.close()
              resolve(all.result.filter(({ thumbnail }) => thumbnail).length)
            }
          }
        }),
    )
  await expect.poll(pictures).toBe(1) // leaving sooner loses it, until the document is opened again
  await page.goto('/')
  await expect(card(page, 'Open to all').locator('img')).toBeVisible()
  await expect(card(page, 'Locked').locator('img')).toHaveCount(0)
})

test('an import that finishes late leaves the person where they went', async ({ page }) => {
  await page.goto('/')
  await choose(page, 'First.pdf', await pdf(1))
  await expect(pageOne(page)).toBeVisible()
  // The PDF worker is fetched once per page load; this one waits. Held in the page, as the service worker answers it.
  await page.addInitScript(() => {
    const real = window.fetch
    const held = new Promise<void>((resolve) => Object.assign(window, { release: resolve }))
    window.fetch = async (...request) => {
      if (String(request[0]).includes('pdf.worker')) await held
      return real(...request)
    }
  })
  await page.goto('/') // the same page, so load it again to fetch the PDF worker afresh
  await page.reload()

  await choose(page, 'Second.pdf', await pdf(1))
  await expect(page.getByRole('status').filter({ hasText: 'Opening…' })).toBeAttached()
  await card(page, 'First').getByRole('link').click()
  await page.evaluate(() => (window as unknown as { release: () => void }).release())
  await expect(pageOne(page)).toBeVisible()
  const stored = () =>
    page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const opening = indexedDB.open('openink')
          opening.onsuccess = () => {
            const count = opening.result.transaction('documents').objectStore('documents').count()
            count.onsuccess = () => {
              opening.result.close()
              resolve(count.result)
            }
          }
        }),
    )
  await expect.poll(stored).toBe(2)
  await expect(page.getByRole('heading', { name: 'First' })).toBeVisible()
  await page.getByRole('link', { name: 'Home' }).click()
  await card(page, 'Second').getByRole('link').click()
  await expect(page.getByRole('heading', { name: 'Second' })).toBeVisible()
  await expect(pageOne(page)).toBeVisible()
})

test('deleting one of several moves the focus to Recent', async ({ page }) => {
  for (const name of ['One', 'Two']) {
    await page.goto('/')
    await choose(page, `${name}.pdf`, await pdf(1))
    await expect(pageOne(page)).toBeVisible()
  }
  await page.getByRole('link', { name: 'Home' }).click()
  await page.getByRole('button', { name: 'Delete One' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
  await expect(card(page, 'One')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Recent' })).toBeFocused()
  await expect(card(page, 'Two')).toBeVisible()
})

test('warns that a signed PDF is signed, and not one that only mentions it', async ({ page }) => {
  const { certificate, keyPair } = await createSelfSignedCertificate({ name: 'Zoe Ink', email: 'zoe@example.com', keyType: 'p-256' })
  const signed = await signPdf(await normalizePdf(await pdf(1)), {
    privateKey: keyPair.privateKey,
    certificateChain: [certificate],
    sessionId: createSessionId(),
    signingTime: new Date(),
  })
  await page.goto('/')
  await choose(page, 'Signed.pdf', Buffer.from(signed))
  const warning = page.getByText('This PDF is already signed. Changing it here will break those signatures.')
  await expect(warning).toBeVisible()
  await page.reload()
  await expect(warning).toBeVisible()

  await page.goto('/')
  await choose(page, 'Mentions it.pdf', Buffer.concat([await pdf(1), Buffer.from('\n% /ByteRange [0 1 2 3]\n')]))
  await expect(page.getByRole('heading', { name: 'Mentions it' })).toBeVisible()
  await expect(pageOne(page)).toBeVisible()
  await expect(warning).toHaveCount(0)
})

test('warns of a signature that the file points past', async ({ page }) => {
  // The xref points at nothing where the signature should be, which a reader could take for no signature.
  const doc = await PDFDocument.load(await pdf(1))
  const signature = doc.context.register(doc.context.obj({ Type: 'Sig', Contents: PDFHexString.of('00') }))
  const field = doc.context.register(doc.context.obj({ FT: 'Sig', Rect: [0, 0, 0, 0], V: signature }))
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ SigFlags: 1, Fields: [field] }))
  const bytes = Buffer.from(await doc.save({ useObjectStreams: false }))
  const offset = (at: number) => String(at).padStart(10, '0')
  const at = bytes.indexOf(`\n${signature.objectNumber} 0 obj`) + 1
  const entry = bytes.indexOf(`${offset(at)} 00000 n`)
  expect(Math.min(at, entry)).toBeGreaterThan(0)
  bytes.write(offset(at + 3), entry)

  await page.goto('/')
  await choose(page, 'Unclear.pdf', bytes)
  await expect(pageOne(page)).toBeVisible()
  await expect(page.getByText('This PDF is already signed. Changing it here will break those signatures.')).toBeVisible()
})

test('says after an import that the browser may clear it, once, and only when it refused to keep it', async ({ page }) => {
  const answer = (kept: boolean) =>
    page.addInitScript((kept) => {
      // Slow to answer, as when a person is asked.
      const later = () => new Promise<boolean>((resolve) => setTimeout(() => resolve(kept), 300))
      let asked = false
      Object.defineProperty(navigator.storage, 'persist', { value: () => later().finally(() => (asked = true)), configurable: true })
      Object.defineProperty(navigator.storage, 'persisted', { value: async () => asked && kept, configurable: true })
    }, kept)
  const notice = page.getByText('This browser may clear this document if your device runs low on space. Make a backup when you\'re done.')

  await answer(false)
  await page.goto('/')
  await choose(page, 'Refused.pdf', await pdf(1))
  await expect(notice).toBeVisible()
  await page.getByRole('button', { name: 'OK' }).click()
  await expect(notice).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Document' })).toBeFocused()
  await page.reload()
  await expect(pageOne(page)).toBeVisible()
  await expect(notice).toHaveCount(0) // from here on Home says it, beside the download

  await answer(true)
  await page.goto('/')
  await page.reload()
  await choose(page, 'Kept.pdf', await pdf(1))
  await expect(page.getByRole('heading', { name: 'Kept' })).toBeVisible()
  await expect(pageOne(page)).toBeVisible()
  await page.waitForTimeout(600) // past the browser's answer
  await expect(notice).toHaveCount(0)
})

test('at its old address, Home says where OpenInk went and how to take a backup across', async ({ page, browser }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'OpenInk' })).toBeVisible()
  await expect(page.getByText('OpenInk has moved')).toHaveCount(0)

  const context = await browser.newContext({ serviceWorkers: 'block' })
  const old = await context.newPage()
  await old.route('https://yuv1s.github.io/openink/**', async (route) => {
    const { pathname } = new URL(route.request().url())
    await route.fulfill({ response: await route.fetch({ url: `http://localhost:5198${pathname.slice('/openink'.length)}` }) })
  })
  await old.goto('https://yuv1s.github.io/openink/')
  await old.getByRole('button', { name: 'Get started' }).click()
  const notice = old.getByText('OpenInk has moved')
  await expect(notice.getByRole('link', { name: 'openinkapp.com' })).toHaveAttribute('href', 'https://openinkapp.com/')
  for (const [name, width] of [['phone', 375], ['desktop', 1280]] as const) {
    await old.setViewportSize({ width, height: 800 })
    await old.screenshot({ path: path.join(outDir, `moved-${name}.png`) })
  }
  await notice.getByRole('link', { name: 'Back it up' }).click()
  await expect(old.getByRole('button', { name: 'Back up everything' })).toBeVisible()
  await context.close()
})

test('a file dropped on an open document does not take the person out of OpenInk', async ({ page }) => {
  await page.goto('/')
  await choose(page, 'Open.pdf', await pdf(1))
  await expect(pageOne(page)).toBeVisible()
  expect(await give(page, 'drop', 'Other.pdf', await pdf(1))).toBe(false) // or the browser would open it itself
  await expect(page.getByRole('heading', { name: 'Open' })).toBeVisible()
})

test('zooms with the buttons, the keyboard and the wheel', async ({ page }) => {
  await page.goto('/')
  await choose(page, 'Zoom.pdf', await pdf())
  const percent = page.getByRole('button', { name: 'fit the width' })
  await expect(percent).toHaveText('100%') // a page's real size, as the window has room for it
  const width = () => pageOne(page).evaluate((canvas) => canvas.getBoundingClientRect().width)
  await expect.poll(width).toBe(816)

  await page.getByRole('button', { name: 'Zoom in' }).click()
  await expect(percent).toHaveText('110%')
  await expect.poll(width).toBeCloseTo(897.6, 0)
  await page.getByRole('button', { name: 'Zoom out' }).click()
  await page.getByRole('button', { name: 'Zoom out' }).click()
  await expect(percent).toHaveText('90%')
  await page.keyboard.press('Control+=')
  await expect(percent).toHaveText('100%')
  await page.keyboard.press('Control+-')
  await page.keyboard.press('Control+0')
  await expect(percent).toHaveText('100%')

  await page.getByRole('region', { name: 'Document' }).hover()
  await page.keyboard.down('Control')
  await page.mouse.wheel(0, -100)
  await page.keyboard.up('Control')
  await expect(percent).toHaveText('122%')

  // On a phone the page fits the width.
  await percent.click()
  await page.setViewportSize({ width: 375, height: 700 })
  await expect(percent).toHaveText('44%')
})

test('downloads a document as it came, and deletes it once confirmed', async ({ page }) => {
  const bytes = await pdf(1)
  await page.goto('/')
  await choose(page, 'Keep.pdf', bytes)
  await expect(pageOne(page)).toBeVisible()
  await page.getByRole('link', { name: 'Home' }).click()

  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download original: Keep' }).click()
  const download = await downloading
  expect(download.suggestedFilename()).toBe('Keep.pdf')
  expect(readFileSync(await download.path()).equals(bytes)).toBe(true)

  const confirm = page.getByRole('alertdialog', { name: 'Delete "Keep"?' })
  await page.getByRole('button', { name: 'Delete Keep' }).click()
  await confirm.getByRole('button', { name: 'Cancel' }).click()
  await expect(card(page, 'Keep')).toBeVisible()
  const link = await card(page, 'Keep').getByRole('link').getAttribute('href')
  await page.getByRole('button', { name: 'Delete Keep' }).click()
  await confirm.getByRole('button', { name: 'Delete' }).click()
  await expect(card(page, 'Keep')).toHaveCount(0)
  await expect(page.locator('input[type=file]')).toBeFocused()
  await page.reload()
  await expect(page.getByText('Drop a PDF here')).toBeVisible()
  await expect(card(page, 'Keep')).toHaveCount(0)

  // An old link to it says so, and leads back.
  await page.goto(`/${link}`)
  await expect(page.getByRole('alert')).toHaveText("This document isn't on this device anymore.")
  await page.getByRole('link', { name: 'Back to Home' }).click()
  await expect(page.getByText('Drop a PDF here')).toBeVisible()
})

// Signing: making a signature, placing it and changing where it is.

const region = (page: Page) => page.getByRole('region', { name: 'Document' })
const tool = (page: Page) => page.getByRole('button', { name: 'Signature', exact: true })
const pad = (page: Page) => page.getByRole('dialog', { name: 'Add your signature' })
const placed = (page: Page, number = 1) => page.getByRole('button', { name: `Signature, page ${number}` })
const ink = (item: Locator) => item.locator('[data-ink]')
/** The size of the picture an item's ink is cut from. */
const pictureSize = (item: Locator) =>
  ink(item).evaluate(async (element) => {
    const image = new Image()
    image.src = getComputedStyle(element).maskImage.slice(5, -2) // url("…")
    await image.decode()
    return [image.naturalWidth, image.naturalHeight]
  })
const undo = (page: Page) => page.getByRole('button', { name: 'Undo', exact: true })
async function saved(page: Page) {
  await page.waitForTimeout(350) // the app goes on saying "Saved" for the first 300 ms of a save
  await expect(page.getByText('Saved', { exact: true })).toBeAttached()
}

const STROKES = [
  [[0.2, 0.6], [0.3, 0.25], [0.35, 0.7], [0.45, 0.4], [0.55, 0.65]],
  [[0.5, 0.5], [0.65, 0.35], [0.8, 0.55]],
]

/** Answers what is asked before the first signature. */
async function answerName(page: Page, name?: string) {
  const dialog = page.getByRole('dialog', { name: "What's your name?" })
  if (name) await dialog.getByLabel('Full name').fill(name)
  await dialog.getByRole('button', { name: name ? 'Continue' : 'Skip' }).click()
}

/** Opens the pad for the first time and draws on it with the mouse. */
async function drawStrokes(page: Page) {
  await tool(page).click()
  await answerName(page)
  await draw(page)
}

async function draw(page: Page) {
  const canvas = pad(page).getByRole('img', { name: 'Signature pad' })
  await canvas.hover() // waits until the dialog has stopped moving
  const box = (await canvas.boundingBox())!
  for (const [start, ...rest] of STROKES) {
    await page.mouse.move(box.x + start[0] * box.width, box.y + start[1] * box.height)
    await page.mouse.down()
    for (const [x, y] of rest) await page.mouse.move(box.x + x * box.width, box.y + y * box.height, { steps: 8 })
    await page.mouse.up()
  }
}

async function drawSignature(page: Page) {
  await drawStrokes(page)
  await pad(page).getByRole('button', { name: 'Use signature' }).click()
  await expect(pad(page)).toBeHidden()
  await expect(region(page)).toBeFocused()
}

/** It has none for a moment while its page is drawn anew. */
const boxOf = async (target: Locator) => {
  let box: Awaited<ReturnType<Locator['boundingBox']>> = null
  await expect(async () => expect((box = await target.boundingBox())).not.toBeNull()).toPass()
  return box!
}
/** The middle of something, in the window, to the nearest half pixel. An item is placed by the middle of its ink. */
async function middle(target: Locator) {
  const { x, y, width, height } = await boxOf(target)
  return [x + width / 2, y + height / 2].map((value) => Math.round(value * 2) / 2)
}
const near = ([x, y]: number[]) => [expect.closeTo(x, 0), expect.closeTo(y, 0)]

async function open(page: Page, name: string, buffer: Buffer) {
  // Or the notice after an import takes a row above the pages, until the next reload.
  await page.addInitScript(() => Object.defineProperty(navigator.storage, 'persisted', { value: async () => true }))
  await page.goto('/')
  await choose(page, `${name}.pdf`, buffer)
  await expect(pageOne(page)).toBeVisible()
  await expect(tool(page)).toBeEnabled()
}

const savedSignatures = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const opening = indexedDB.open('openink')
        opening.onsuccess = () => {
          const count = opening.result.transaction('signatures').objectStore('signatures').count()
          count.onsuccess = () => {
            opening.result.close()
            resolve(count.result)
          }
        }
      }),
  )

const storedItems = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<{ x: number; y: number; w: number; h: number; rotation: number }[]>((resolve) => {
        const opening = indexedDB.open('openink')
        opening.onsuccess = () => {
          const all = opening.result.transaction('documents').objectStore('documents').getAll()
          all.onsuccess = () => {
            opening.result.close()
            resolve(all.result[0].items)
          }
        }
      }),
  )

test('places a drawn signature, moves it, and undoes it all after a reload', async ({ page }) => {
  await open(page, 'Lease', await pdf())
  await drawSignature(page)
  await page.mouse.click(600, 400)
  const item = placed(page)
  await expect(item).toBeFocused()
  expect(await middle(ink(item))).toEqual(near([600, 400]))
  // Cropped to the ink, drawn at print size, and no bigger than a paper form leaves room for.
  const picture = await pictureSize(item)
  const { width, height } = (await ink(item).boundingBox())!
  expect(Math.max(...picture)).toBe(1600)
  expect(picture[0] / picture[1]).toBeCloseTo(width / height, 1)
  expect(width).toBeLessThanOrEqual(214) // 160 points
  expect(height).toBeLessThanOrEqual(75) // 56 points

  await page.mouse.move(600, 400)
  await page.mouse.down()
  await page.mouse.move(700, 460, { steps: 5 })
  await page.mouse.up()
  await expect.poll(() => middle(ink(item))).toEqual(near([700, 460]))
  // It is at the bottom of the view here, and what it offers isn't cut off.
  await expect(page.getByRole('button', { name: 'Delete signature' })).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('ArrowRight') // a point, 96/72 of a pixel
  await page.keyboard.press('Shift+ArrowDown')
  const end = near([700 + 4 / 3, 460 + 40 / 3])
  await expect.poll(() => middle(ink(item))).toEqual(end)
  await saved(page)

  await page.reload()
  await expect(item).toBeVisible()
  expect(await middle(ink(item))).toEqual(end)
  await page.keyboard.press('Control+z')
  await page.keyboard.press('Control+z')
  await expect.poll(() => middle(ink(item))).toEqual(near([700, 460]))
  await undo(page).click()
  await expect.poll(() => middle(ink(item))).toEqual(near([600, 400]))
  await undo(page).click()
  await expect(item).toHaveCount(0)
  await expect(undo(page)).toHaveAttribute('aria-disabled', 'true')
  for (let times = 0; times < 3; times++) await page.keyboard.press('Control+Shift+z')
  await page.keyboard.press('Control+y')
  await expect.poll(() => middle(ink(item))).toEqual(end)

  // Deleted with the key and with the button, and the keys then scroll the document again.
  await item.focus()
  await page.keyboard.press('Delete')
  await expect(item).toHaveCount(0)
  await expect(region(page)).toBeFocused()
  await undo(page).click()
  await item.click()
  await page.getByRole('button', { name: 'Delete signature' }).click()
  await expect(item).toHaveCount(0)
  await expect(region(page)).toBeFocused()
  await saved(page)
  await page.reload()
  await expect(tool(page)).toBeEnabled()
  await expect(item).toHaveCount(0)
})

test('places a signature with the keyboard, and Escape stops', async ({ page }) => {
  await open(page, 'Keys', await pdf(1))
  await drawSignature(page)
  await page.keyboard.press('Escape')
  await expect(page.getByText('Click where your signature goes')).toHaveCount(0)
  await page.mouse.click(600, 400)
  await expect(placed(page)).toHaveCount(0)

  await tool(page).click() // it was saved, so there is nothing to draw
  await expect(region(page)).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(placed(page)).toBeFocused()
  expect(await middle(ink(placed(page)))).toEqual(near(await middle(region(page))))

  const remove = page.getByRole('button', { name: 'Delete signature' })
  await expect(remove).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(remove).toHaveCount(0)
  await expect(region(page)).toBeFocused()
})

test('drags a signature to the next page, and lets it go off no page', async ({ page }) => {
  await open(page, 'Two', await pdf(2))
  await region(page).evaluate((element) => (element.scrollTop = 900))
  await drawSignature(page)
  const second = (await page.locator('canvas[data-page="2"]').boundingBox())!
  await page.mouse.click(600, second.y - 60)
  await expect(placed(page)).toBeFocused()
  await page.mouse.move(600, second.y - 60)
  await page.mouse.down()
  await page.keyboard.down('Alt') // exactly where it is let go, not snapped to the margin beside it
  await page.mouse.move(600, second.y + 100, { steps: 5 })
  await page.mouse.up()
  await page.keyboard.up('Alt')
  await expect(placed(page, 2)).toBeFocused()
  expect(await middle(ink(placed(page, 2)))).toEqual(near([600, second.y + 100]))

  await page.mouse.down()
  await page.mouse.move(5, second.y + 100, { steps: 5 }) // beside the page
  await page.mouse.up()
  await expect.poll(async () => (await boxOf(ink(placed(page, 2)))).x).toBeCloseTo(second.x, 0)
})

test('a drag shows where it will land: stopped at the edge of the page, and at the size it has on a smaller one', async ({ page }) => {
  const doc = await PDFDocument.create()
  for (const size of [[612, 792], [612, 60]] as [number, number][]) doc.addPage(size)
  await open(page, 'Sizes', Buffer.from(await doc.save()))
  await region(page).evaluate((element) => (element.scrollTop = 900))
  await drawSignature(page)
  const second = await boxOf(page.locator('canvas[data-page="2"]'))
  await page.mouse.click(600, second.y - 100)
  const item = page.locator('[data-selected]')
  await expect(item).toBeFocused()
  const settled = async (scale = 1) => {
    await item.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)))
    const { width, height } = await boxOf(ink(item))
    return [...(await middle(ink(item))), width / scale, height / scale]
  }
  const before = await settled()

  for (const [x, y] of [[second.x + 2, second.y - 100], [600, second.y + second.height / 2]]) {
    await page.mouse.move(...((await middle(item)) as [number, number]))
    await page.mouse.down()
    await page.mouse.move(x, y, { steps: 5 })
    const held = await settled(1.03) // it is lifted while it is held
    expect(held[0] - held[2] / 2).toBeGreaterThan(second.x - 1)
    await page.mouse.up()
    expect(await settled()).toEqual(held.map((value) => expect.closeTo(value, 0)))
  }
  expect((await settled())[3]).toBeLessThan(before[3] - 5) // the low page shrank it
})

test('a signature reads upright on a page that is turned', async ({ page }) => {
  const doc = await PDFDocument.create()
  doc.addPage([612, 792]).setRotation(degrees(90))
  await open(page, 'Turned', Buffer.from(await doc.save()))
  await drawSignature(page)
  await page.mouse.click(500, 300)
  expect(await middle(ink(placed(page)))).toEqual(near([500, 300]))
  const { width, height } = (await ink(placed(page)).boundingBox())!
  expect(width).toBeGreaterThan(height)
  await saved(page)

  // Shown a quarter turn clockwise, so a point `down` from the top as shown is `down` from the page's own left.
  const shown = (await pageOne(page).boundingBox())!
  const scale = shown.width / 792
  const [item] = await storedItems(page)
  expect(item.rotation).toBe(270)
  expect(item.h).toBeGreaterThan(item.w)
  expect(item.x + item.w / 2).toBeCloseTo((300 - shown.y) / scale, 0)
  expect(item.y + item.h / 2).toBeCloseTo(792 - (500 - shown.x) / scale, 0)
})

test('the pad takes back a stroke, clears, and keeps the whole drawing in a smaller window', async ({ page }) => {
  await open(page, 'Pad', await pdf(1))
  const use = pad(page).getByRole('button', { name: 'Use signature' })
  const drawn = () =>
    pad(page)
      .getByRole('img', { name: 'Signature pad' })
      .evaluate((canvas: HTMLCanvasElement) => {
        const { width, height } = canvas
        const { data } = canvas.getContext('2d')!.getImageData(0, 0, width, height)
        const columns = Array.from({ length: width }, (_, x) => x).filter((x) =>
          Array.from({ length: height }, (_, y) => data[(y * width + x) * 4 + 3]).some(Boolean),
        )
        return columns.length ? [columns[0] / width, columns.at(-1)! / width] : []
      })

  await drawStrokes(page)
  expect(await drawn()).toEqual([expect.closeTo(0.2, 1), expect.closeTo(0.8, 1)])
  // Looking at another tab loses nothing, and its undo is its own.
  await pad(page).getByRole('tab', { name: 'Type' }).click()
  await pad(page).getByLabel('Your name').fill('Zoe')
  await page.keyboard.press('Control+z')
  await pad(page).getByRole('tab', { name: 'Draw' }).click()
  await expect.poll(drawn).toEqual([expect.closeTo(0.2, 1), expect.closeTo(0.8, 1)])
  await page.setViewportSize({ width: 375, height: 600 })
  await expect.poll(async () => (await drawn())[1]).toBeLessThan(1)
  await expect.poll(async () => (await drawn())[1]).toBeGreaterThan(0.9) // it only just fits, and all of it is there
  // Back in the wide pad, once that has stopped growing, it is as small as it was made: 335 of 536 pixels.
  await page.setViewportSize({ width: 1280, height: 720 })
  await expect.poll(async () => (await drawn())[1]).toBeCloseTo(0.62, 1)

  await page.keyboard.press('Control+z')
  await expect.poll(async () => (await drawn())[1]).toBeCloseTo(0.43, 1) // the first stroke alone
  await pad(page).getByRole('button', { name: 'Clear' }).click()
  expect(await drawn()).toEqual([])
  await expect(use).toHaveAttribute('aria-disabled', 'true')
  await expect(pad(page).getByText('Sign here')).toBeVisible()
  await pad(page).getByRole('button', { name: 'Cancel' }).click()
  await expect(pad(page)).toBeHidden()
  await expect(tool(page)).toBeFocused()
})

test('a second tab reads the document, and edits it once the first is closed', async ({ page, context }) => {
  await open(page, 'Shared', await pdf(1))
  await drawSignature(page)
  await page.mouse.click(600, 400)
  await saved(page)

  const other = await context.newPage()
  await other.goto(page.url())
  const notice = other.getByText('This document is open in another tab.')
  await expect(notice).toBeVisible()
  await expect(other.getByRole('img', { name: 'Signature, page 1' })).toBeVisible()
  await expect(tool(other)).toBeDisabled()
  await expect(undo(other)).toHaveCount(0)

  await page.keyboard.press('Shift+ArrowDown') // the last change there is what the other tab goes on from
  await saved(page)
  await page.close()
  await expect(notice).toHaveCount(0)
  await expect(tool(other)).toBeEnabled()
  expect(await middle(ink(placed(other)))).toEqual(near([600, 400 + 40 / 3]))
})

/** Has every write fail for want of room while `window.full` is there. */
const canFillUp = (page: Page) =>
  page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...record) {
      if ('full' in window) {
        Object.assign(window, { refused: ((window as { refused?: number }).refused ?? 0) + 1 })
        throw new DOMException('No room', 'QuotaExceededError')
      }
      return put.apply(this, record)
    }
  })
/** Does something that is saved by itself, and waits until there was no room for that. */
async function isRefused(page: Page, does: () => Promise<void>) {
  const refused = () => page.evaluate(() => (window as { refused?: number }).refused ?? 0)
  const before = await refused()
  await does()
  await expect.poll(refused).toBeGreaterThan(before)
}

test('a signature there is no room to save can be used all the same', async ({ page }) => {
  await canFillUp(page)
  await open(page, 'No room', await pdf(1))
  await drawStrokes(page)
  await page.evaluate(() => Object.assign(window, { full: true }))
  const use = pad(page).getByRole('button', { name: 'Use signature' })
  await use.click()
  await expect(pad(page).getByRole('alert')).toContainText('This device is out of space.')
  await expect(pad(page).getByRole('alert')).toContainText('untick the box below')
  await pad(page).getByRole('checkbox', { name: 'Save to my signatures' }).uncheck()
  await use.click()
  await expect(pad(page)).toBeHidden()
  await page.evaluate(() => Reflect.deleteProperty(window, 'full'))
  await page.mouse.click(600, 400)
  await expect(placed(page)).toBeFocused()
  await saved(page)
})

test('says when a change could not be saved, and saves it on trying again', async ({ page }) => {
  await canFillUp(page)
  await open(page, 'Full', await pdf(1))
  await drawSignature(page)
  await page.evaluate(() => Object.assign(window, { full: true }))
  await page.mouse.click(600, 400)
  await expect(page.getByText('This device is out of space.')).toBeVisible()
  await expect(page.getByText('Not saved')).toBeVisible()
  await expect(placed(page)).toBeVisible() // still there to be saved
  await page.evaluate(() => Reflect.deleteProperty(window, 'full'))
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByText('This device is out of space.')).toHaveCount(0)
  await saved(page)
  await page.reload()
  await expect(placed(page)).toBeVisible()
})

test('keeps a change that could not be saved while the person makes room on Home', async ({ page }) => {
  await canFillUp(page)
  await open(page, 'Old', await pdf(1))
  await page.getByRole('link', { name: 'Home' }).click()
  await choose(page, 'Full.pdf', await pdf(1))
  await expect(page.getByRole('heading', { name: 'Full' })).toBeVisible()
  await expect(pageOne(page)).toBeVisible()
  await expect(tool(page)).toBeEnabled()
  await drawSignature(page)
  await page.evaluate(() => Object.assign(window, { full: true }))
  await page.mouse.click(600, 400)
  await expect(page.getByText('Not saved')).toBeVisible()

  // Back in the document, it is as it was left.
  await page.getByRole('link', { name: 'Home' }).click()
  await page.getByRole('link', { name: 'Full' }).click()
  await expect(placed(page)).toBeVisible()
  await expect(page.getByText('Not saved')).toBeVisible()
  expect(await storedItems(page)).toEqual([])

  // With another document deleted there is room, and the change is saved without going back.
  await page.getByRole('link', { name: 'Home' }).click()
  await page.evaluate(() => Reflect.deleteProperty(window, 'full'))
  await page.getByRole('button', { name: 'Delete Old' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
  await expect.poll(() => storedItems(page)).toHaveLength(1)
  await page.reload()
  await page.getByRole('link', { name: 'Full' }).click()
  await expect(placed(page)).toBeVisible()
  await saved(page)
})

test('asks for a name once, writes it and its initials, and places the default from then on', async ({ page }) => {
  await open(page, 'Typed', await pdf(1))
  await tool(page).click()
  await answerName(page, 'Zoe Ink')
  await pad(page).getByRole('tab', { name: 'Type' }).click()
  const typed = pad(page).getByLabel('Your name')
  const use = pad(page).getByRole('button', { name: 'Use signature' })
  await expect(typed).toHaveValue('Zoe Ink')
  await typed.fill(' ')
  await expect(use).toHaveAttribute('aria-disabled', 'true')
  // However wide the letters are, all of them show.
  const widest = () =>
    pad(page)
      .getByRole('group', { name: 'Handwriting' })
      .locator('label')
      .evaluateAll((tiles) =>
        Math.max(...tiles.map((tile) => tile.querySelector('span')!.getBoundingClientRect().width / tile.getBoundingClientRect().width)),
      )
  await typed.fill('WWWWWW MMMMMM')
  await expect.poll(widest).toBeCloseTo(0.85, 1)
  await typed.fill('Zoe Ink')
  await pad(page).getByRole('radio', { name: 'Flowing' }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(pad(page).getByRole('radio', { name: 'Smooth' })).toBeChecked()
  await use.click()
  await expect(pad(page)).toBeHidden()
  await expect(region(page)).toBeFocused()
  await page.mouse.click(600, 300)
  await expect(placed(page)).toBeFocused()
  expect(Math.max(...(await pictureSize(placed(page))))).toBe(1600)

  // From here on the tool places it at once.
  await tool(page).click()
  await expect(region(page)).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(placed(page)).toHaveCount(2)

  await page.getByRole('button', { name: 'Initials', exact: true }).click()
  const initials = page.getByRole('dialog', { name: 'Add your initials' })
  await initials.getByRole('tab', { name: 'Type' }).click()
  await expect(initials.getByLabel('Your initials')).toHaveValue('ZI')
  await initials.getByRole('button', { name: 'Use initials' }).click()
  await expect(initials).toBeHidden()
  await expect(region(page)).toBeFocused() // the dialog hands it over a moment after it goes
  await page.mouse.click(600, 500)
  await expect(page.getByRole('button', { name: 'Initials, page 1' })).toBeFocused()
  await saved(page)
})

test('a signature that is not saved is used once, and a skipped name is not asked for again', async ({ page }) => {
  await open(page, 'Once', await pdf(1))
  await drawStrokes(page)
  await pad(page).getByRole('checkbox', { name: 'Save to my signatures' }).uncheck()
  await pad(page).getByRole('button', { name: 'Use signature' }).click()
  await expect(pad(page)).toBeHidden()
  await expect(region(page)).toBeFocused() // the dialog hands it over a moment after it goes
  await page.mouse.click(600, 400)
  await expect(placed(page)).toBeFocused()
  await saved(page)

  await page.reload()
  await tool(page).click()
  await expect(pad(page)).toBeVisible()
  await pad(page).getByRole('tab', { name: 'Type' }).click()
  await expect(pad(page).getByLabel('Your name')).toHaveValue('')
})

test('takes the ink from a photo, and says when there is none', async ({ page }) => {
  /** Paper in a shadow that deepens to the right, with or without a line of ink from 200 to 600. */
  const photo = async (ink: boolean) => {
    const bytes = await page.evaluate(async (ink) => {
      const canvas = document.createElement('canvas')
      canvas.width = 800
      canvas.height = 600
      const context = canvas.getContext('2d')!
      const shadow = context.createLinearGradient(0, 0, 800, 0)
      shadow.addColorStop(0, '#f4f1ea')
      shadow.addColorStop(1, '#8f8c86')
      context.fillStyle = shadow
      context.fillRect(0, 0, 800, 600)
      context.strokeStyle = '#1b1b22'
      context.lineWidth = 8
      context.moveTo(200, 250)
      context.lineTo(600, 350)
      if (ink) context.stroke()
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve))
      return [...new Uint8Array(await blob!.arrayBuffer())]
    }, ink)
    return { name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from(bytes) }
  }

  await open(page, 'Photo', await pdf(1))
  await tool(page).click()
  await answerName(page)
  await pad(page).getByRole('tab', { name: 'Upload' }).click()
  const input = pad(page).locator('input[type=file]')
  const use = pad(page).getByRole('button', { name: 'Use signature' })
  await input.setInputFiles({ name: 'notes.png', mimeType: 'image/png', buffer: Buffer.from('not a picture') })
  await expect(pad(page).getByRole('alert')).toHaveText("OpenInk can't read that picture. Try a PNG or a JPEG.")
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><path d="M200 250 600 350" stroke="#000" stroke-width="8"/></svg>'
  await input.setInputFiles(await photo(false))
  await expect(pad(page).getByRole('alert')).toContainText("OpenInk couldn't find any ink in that picture.")
  await input.setInputFiles({ name: 'signature.png', mimeType: 'image/svg+xml', buffer: Buffer.from(svg) })
  await expect(pad(page).getByRole('alert')).toHaveText("OpenInk can't read that picture. Try a PNG or a JPEG.")
  await input.setInputFiles(await photo(false))
  await expect(pad(page).getByRole('alert')).toContainText("OpenInk couldn't find any ink in that picture.")
  await expect(use).toHaveAttribute('aria-disabled', 'true')

  await input.setInputFiles(await photo(true))
  await expect(pad(page).getByRole('img', { name: 'Your photo' })).toBeVisible()
  await expect(pad(page).getByRole('alert')).toHaveCount(0)
  const after = () =>
    pad(page)
      .getByRole('img', { name: 'The ink found in it' })
      .evaluate((canvas: HTMLCanvasElement) => {
        const { width, height } = canvas
        const copy = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })!
        copy.drawImage(canvas, 0, 0)
        const { data } = copy.getImageData(0, 0, width, height)
        const pixel = (x: number, y: number) => [...data.slice((y * width + x) * 4, (y * width + x) * 4 + 4)]
        return { width, height, middle: pixel(Math.round(width / 2), Math.round(height / 2)), corner: pixel(width - 1, 0)[3] }
      })
  // The line alone, whole from the light into the shadow, and the paper gone.
  expect(await after()).toEqual({
    width: expect.closeTo(402, -1),
    height: expect.closeTo(108, -1),
    middle: [22, 24, 29, 255],
    corner: 0,
  })
  await pad(page).getByRole('radio', { name: 'Black' }).and(page.locator(':visible')).focus()
  await page.keyboard.press('ArrowRight')
  await expect.poll(async () => (await after()).middle).toEqual([31, 61, 153, 255])
  await use.click()
  await expect(pad(page)).toBeHidden()
  await expect(region(page)).toBeFocused() // the dialog hands it over a moment after it goes
  await page.mouse.click(600, 400)
  await expect(placed(page)).toBeFocused()
})

/** Starts a write to the saved signatures that every later one waits for, and notes when one is asked for. */
const holdWrites = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const opening = indexedDB.open('openink')
        opening.onsuccess = () => {
          const tx = opening.result.transaction('signatures', 'readwrite')
          let held = true
          const hold = () => {
            if (held) tx.objectStore('signatures').count().onsuccess = hold
          }
          tx.oncomplete = () => opening.result.close()
          Object.assign(window, { letGo: () => (held = false) })
          hold()
          const { transaction } = IDBDatabase.prototype
          IDBDatabase.prototype.transaction = function (stores, mode, ...how) {
            if (mode === 'readwrite' && [stores].flat().includes('signatures')) Object.assign(window, { writeAsked: true })
            return transaction.call(this, stores, mode, ...how)
          }
          resolve()
        }
      }),
  )
const letWritesGo = (page: Page) => page.evaluate(() => (window as unknown as { letGo: () => void }).letGo())

test('cancelled once it is being saved, a signature is kept and not placed', async ({ page }) => {
  await open(page, 'Saving', await pdf(1))
  await drawStrokes(page)
  await holdWrites(page)
  await pad(page).getByRole('button', { name: 'Use signature' }).click()
  await page.waitForFunction(() => 'writeAsked' in window)
  await pad(page).getByRole('button', { name: 'Cancel' }).click()
  await expect(pad(page)).toBeHidden()
  await letWritesGo(page)
  expect(await savedSignatures(page)).toBe(1) // read after the write
  await expect(tool(page)).toBeFocused()
  await expect(page.getByText('Click where your signature goes')).toHaveCount(0)
})

test('cancelled while it is being made, a signature is neither kept nor placed', async ({ page }) => {
  // Holds back the handwriting that a typed signature is made with, until it is let go.
  await page.addInitScript(() => {
    const held: (() => void)[] = []
    Object.assign(window, { held })
    const load = FontFaceSet.prototype.load
    FontFaceSet.prototype.load = async function (font, text) {
      const fonts = await load.call(this, font, text)
      if (text === 'Another') await new Promise<void>((resolve) => held.push(resolve))
      return fonts
    }
  })
  const held = () => page.evaluate(() => (window as unknown as { held: unknown[] }).held.length)
  await open(page, 'Cancelled', await pdf(1))
  await drawStrokes(page)
  const use = pad(page).getByRole('button', { name: 'Use signature' })
  await pad(page).getByRole('tab', { name: 'Type' }).click()
  await pad(page).getByLabel('Your name').fill('Another')
  await use.click()
  await expect.poll(held).toBe(1)
  await pad(page).getByRole('tab', { name: 'Draw' }).click()
  await use.click() // one at a time, whichever tab it is from
  await pad(page).getByRole('button', { name: 'Cancel' }).click()

  await tool(page).click()
  await expect(pad(page).getByText('Sign here')).toBeVisible()
  expect(await held()).toBe(1)
  await page.evaluate(() => (window as unknown as { held: (() => void)[] }).held.splice(0).forEach((letGo) => letGo()))
  expect(await savedSignatures(page)).toBe(0)

  // Finished in the same moment as Escape is pressed.
  await pad(page).getByRole('tab', { name: 'Type' }).click()
  await pad(page).getByLabel('Your name').fill('Another')
  await use.click()
  await expect.poll(held).toBe(1)
  await page.evaluate(() => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    ;(window as unknown as { held: (() => void)[] }).held.splice(0).forEach((letGo) => letGo())
  })
  expect(await savedSignatures(page)).toBe(0)
  await expect(pad(page)).toBeHidden()
  await expect(tool(page)).toBeFocused()
  await expect(page.getByText('Click where your signature goes')).toHaveCount(0)
})

test('a signature and an image are made at once, also when the browser is too busy for `toBlob`', async ({ page }) => {
  await page.addInitScript(() => (HTMLCanvasElement.prototype.toBlob = () => {}))
  await open(page, 'Busy', await pdf(1))
  await drawSignature(page)
  expect(await savedSignatures(page)).toBe(1)
  await page.keyboard.press('Escape')
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Image', exact: true }).click()
  const buffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
  await (await chooser).setFiles({ name: 'dot.png', mimeType: 'image/png', buffer })
  await expect(page.getByText('Click where the image goes')).toBeVisible()
})

test('a saved signature cannot be chosen while it is being deleted', async ({ page }) => {
  await open(page, 'Deleting', await pdf(1))
  await drawSignature(page)

  await tool(page).click()
  await page.getByRole('button', { name: 'Change' }).click()
  const list = page.getByRole('dialog', { name: 'Your signatures' })
  await expect(list).toBeVisible()
  await holdWrites(page)
  await list.getByRole('button', { name: 'Delete signature 1' }).click()
  const confirm = page.getByRole('alertdialog', { name: 'Delete this signature?' })
  await confirm.getByRole('button', { name: 'Delete' }).click()
  await expect(confirm).toBeHidden()
  await list.getByRole('button', { name: 'Use signature 1' }).dispatchEvent('click')
  await letWritesGo(page)
  await expect(pad(page)).toBeVisible() // none is left, so one is made
  expect(await savedSignatures(page)).toBe(0)
  await expect(page.getByText('Click where your signature goes')).toHaveCount(0)
})

test('saved signatures: choosing another, the default, deleting, and no more than five', async ({ page }) => {
  await open(page, 'Several', await pdf(1))
  await drawSignature(page)
  await page.mouse.click(600, 200)
  await expect(placed(page)).toBeFocused()

  const list = page.getByRole('dialog', { name: 'Your signatures' })
  const change = async () => {
    await tool(page).click()
    await page.getByRole('button', { name: 'Change' }).click()
    await expect(list).toBeVisible()
  }
  const typeAnother = async (name: string) => {
    await change()
    await list.getByRole('button', { name: 'New signature' }).click()
    await pad(page).getByRole('tab', { name: 'Type' }).click()
    await pad(page).getByLabel('Your name').fill(name)
    await pad(page).getByRole('button', { name: 'Use signature' }).click()
    await expect(pad(page)).toBeHidden()
  }
  await typeAnother('Second')
  await page.mouse.click(600, 300)
  await expect(placed(page)).toHaveCount(2)

  // The first stays the default until another is chosen.
  await change()
  const rows = list.getByRole('listitem')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0).getByText('Default', { exact: true })).toBeVisible()
  await list.getByRole('button', { name: 'Make signature 2 the default' }).click()
  await expect(rows.nth(1).getByText('Default', { exact: true })).toBeVisible()
  await expect(list.getByRole('button', { name: 'Make signature 1 the default' })).toBeVisible()

  // Deleted, it passes the default on, and what was placed stays. Cancel then places nothing.
  await list.getByRole('button', { name: 'Delete signature 2' }).click()
  const confirm = page.getByRole('alertdialog', { name: 'Delete this signature?' })
  await confirm.getByRole('button', { name: 'Delete' }).click()
  await expect(rows).toHaveCount(1)
  await expect(rows.getByText('Default', { exact: true })).toBeVisible()
  await expect.poll(() => list.evaluate((dialog) => dialog.contains(document.activeElement))).toBe(true)
  await list.getByRole('button', { name: 'Cancel' }).click()
  await expect(list).toBeHidden()
  await expect(tool(page)).toBeFocused()
  await page.mouse.click(400, 550) // the page, clear of the bar under the last one placed
  await expect(placed(page)).toHaveCount(2)

  for (const name of ['Second', 'Third', 'Fourth', 'Fifth']) {
    await typeAnother(name)
    await page.keyboard.press('Escape')
  }
  await change()
  await expect(rows).toHaveCount(5)
  await list.getByRole('button', { name: 'New signature' }).click()
  await expect(pad(page).getByText('You have 5 saved signatures, the most OpenInk keeps.').first()).toBeVisible()
  await expect(pad(page).getByRole('checkbox', { name: 'Save to my signatures' })).toHaveCount(0)
  await pad(page).getByRole('button', { name: 'Cancel' }).click()
  await saved(page)
  await page.reload()
  await expect(placed(page)).toHaveCount(2)
})

// Changing what was placed: its size, how it looks and what it says.

const properties = (page: Page) => page.getByRole('complementary', { name: 'Properties' })
const named = (page: Page, label: string) => page.getByRole('button', { name: label, exact: true })
const chooseTool = (page: Page, name: string) => page.getByRole('region', { name: 'Tools' }).getByRole('button', { name, exact: true }).click()
const nearBox = ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) => ({
  x: expect.closeTo(x, 0),
  y: expect.closeTo(y, 0),
  width: expect.closeTo(width, 0),
  height: expect.closeTo(height, 0),
})

/** Takes hold of a corner of the chosen item and drags it, without letting go. */
async function pull(page: Page, corner: string, by: [x: number, y: number]) {
  const handle = page.locator(`[data-corner="${corner}"]`)
  await handle.hover()
  const [x, y] = await middle(handle)
  await page.mouse.down()
  await page.mouse.move(x + by[0], y + by[1], { steps: 5 })
}

test('a corner resizes a signature: in shape, freely with Shift, and never off the page', async ({ page }) => {
  await open(page, 'Resize', await pdf(1))
  await drawSignature(page)
  await page.mouse.click(500, 300)
  const shown = ink(placed(page))
  const first = await boxOf(shown)
  const shape = first.height / first.width

  // Along its diagonal, with the opposite corner held.
  await pull(page, 'bottom-right', [80, 80 * shape])
  await page.mouse.up()
  const larger = { ...first, width: first.width + 80, height: first.height + 80 * shape }
  await expect.poll(() => boxOf(shown)).toEqual(nearBox(larger))
  await expect(placed(page)).toBeFocused()

  // Escape lets go of it as it was.
  await pull(page, 'top-left', [40, 40])
  await expect.poll(async () => (await boxOf(shown)).x).toBeGreaterThan(larger.x + 10)
  await page.keyboard.press('Escape')
  await expect.poll(() => boxOf(shown)).toEqual(nearBox(larger))
  await page.mouse.up()
  await expect.poll(() => boxOf(shown)).toEqual(nearBox(larger))

  await page.keyboard.down('Shift')
  await pull(page, 'bottom-left', [0, 40])
  await page.mouse.up()
  await page.keyboard.up('Shift')
  const stretched = { ...larger, height: larger.height + 40 }
  await expect.poll(() => boxOf(shown)).toEqual(nearBox(stretched))

  // As far as the page goes, whichever side it reaches first.
  const sheet = await boxOf(pageOne(page))
  await pull(page, 'top-left', [-350, -225])
  await page.mouse.up()
  await expect.poll(async () => (await boxOf(shown)).width).toBeGreaterThan(stretched.width + 20)
  const most = await boxOf(shown)
  expect(Math.min(most.x - sheet.x, most.y - sheet.y)).toBeCloseTo(0, 0)
  expect(most.height / most.width).toBeCloseTo(stretched.height / stretched.width, 2)
  expect([most.x + most.width, most.y + most.height]).toEqual(near([stretched.x + stretched.width, stretched.y + stretched.height]))

  await saved(page)
  await page.reload()
  await expect(placed(page)).toBeVisible()
  expect(await boxOf(shown)).toEqual(nearBox(most))
  await undo(page).click()
  await expect.poll(() => boxOf(shown)).toEqual(nearBox(stretched))
  await undo(page).click()
  await expect.poll(() => boxOf(shown)).toEqual(nearBox(larger))
  await undo(page).click() // one for each drag, and none for the one that was let go
  await expect.poll(() => boxOf(shown)).toEqual(nearBox(first))
})

test('Smaller and Larger resize with the keyboard, until they say they can do no more', async ({ page }) => {
  await open(page, 'Sizes', await pdf(1))
  await drawSignature(page)
  await page.mouse.click(556, 400)
  const shown = ink(placed(page))
  const first = await boxOf(shown)
  await named(page, 'Larger').focus()
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await boxOf(shown)).width).toBeCloseTo(first.width * 1.1, 0)
  expect(await middle(shown)).toEqual(near([556, 400]))

  const pressUntilDone = async (name: string) => {
    const button = named(page, name)
    await button.focus()
    for (let times = 0; times < 60 && (await button.getAttribute('aria-disabled')) !== 'true'; times++) await page.keyboard.press('Enter')
    await expect(button).toHaveAttribute('aria-disabled', 'true')
    await expect(button).toBeFocused()
    const end = await boxOf(shown)
    await page.keyboard.press('Enter')
    expect(await boxOf(shown)).toEqual(end)
    return end
  }
  const least = await pressUntilDone('Smaller')
  expect(Math.min(least.width, least.height)).toBeCloseTo(8 * (96 / 72), 0)
  const most = await pressUntilDone('Larger')
  const sheet = await boxOf(pageOne(page))
  expect(Math.min(sheet.width - most.width, sheet.height - most.height)).toBeLessThan(17) // the page's width, or its height less the line's
  expect(most.x).toBeGreaterThanOrEqual(sheet.x - 0.5)
  expect(most.y).toBeGreaterThanOrEqual(sheet.y - 0.5)
})

test('properties change the ink and the line under a signature, which stays on the page', async ({ page }) => {
  await page.clock.setFixedTime(new Date(2026, 8, 7, 12))
  await open(page, 'Looks', await pdf(1))
  const panel = properties(page)
  await expect(panel).toHaveText('Choose something you placed to change how it looks.')
  await drawSignature(page)
  await region(page).evaluate((element) => (element.scrollTop = element.scrollHeight))
  const sheet = await boxOf(pageOne(page))
  await page.mouse.click(500, sheet.y + sheet.height - 5)
  const line = placed(page).locator('[data-id-line]')
  await expect(line).toHaveText('Signed · 7 Sep 2026 · ID ••••-••••')
  const under = await boxOf(line)
  expect(under.y + under.height).toBeCloseTo(sheet.y + sheet.height, 0)
  const above = await boxOf(ink(placed(page)))
  expect(above.y + above.height).toBeCloseTo(under.y, 0)

  const color = () => ink(placed(page)).evaluate((element) => getComputedStyle(element).color)
  expect(await color()).toBe('rgb(22, 24, 29)')
  await panel.getByRole('radio', { name: 'Black' }).focus()
  await page.keyboard.press('ArrowRight')
  await expect.poll(color).toBe('rgb(31, 61, 153)')
  await panel.getByRole('checkbox', { name: 'Name, date and ID under it' }).uncheck()
  await expect(line).toHaveCount(0)
  await saved(page)

  await page.reload()
  await expect(placed(page)).toBeVisible()
  expect(await color()).toBe('rgb(31, 61, 153)')
  await expect(line).toHaveCount(0)
  await undo(page).click()
  await expect(line).toHaveCount(1)
  await undo(page).click()
  await expect.poll(color).toBe('rgb(22, 24, 29)')
})

test('a date is written the way the last one was, and keeps its own day', async ({ page }) => {
  await page.clock.setFixedTime(new Date(2026, 8, 7, 12))
  await open(page, 'Dates', await pdf(1))
  await chooseTool(page, 'Date')
  await expect(page.getByText('Click where the date goes')).toBeVisible()
  await page.mouse.click(500, 300)
  await expect(named(page, 'Date, page 1: 7 Sep 2026')).toBeFocused()
  const before = await boxOf(named(page, 'Date, page 1: 7 Sep 2026'))
  await properties(page).getByLabel('Format').selectOption('MMMM d, yyyy')
  const long = named(page, 'Date, page 1: September 7, 2026')
  await expect(long).toBeVisible()
  expect((await boxOf(long)).width).toBeGreaterThan(before.width + 20) // it makes room for what it says
  await saved(page)

  // Its day is the one it is placed on, even when its tool was chosen before midnight.
  await page.clock.setFixedTime(new Date(2026, 8, 8, 23, 59))
  await page.reload()
  await expect(long).toBeVisible()
  await chooseTool(page, 'Date')
  await expect(page.getByText('Click where the date goes')).toBeVisible()
  await page.clock.setFixedTime(new Date(2026, 8, 9, 0, 1))
  await page.mouse.click(500, 400)
  await expect(named(page, 'Date, page 1: September 9, 2026')).toBeFocused()
})

test('of two tools chosen at once, the last is the one placed', async ({ page }) => {
  await open(page, 'Quick', await pdf(1))
  await drawSignature(page)
  await page.keyboard.press('Escape')
  await page.getByRole('region', { name: 'Tools' }).evaluate((tools) => {
    const press = (name: string) => [...tools.querySelectorAll('button')].find((button) => button.textContent === name)!.click()
    press('Signature') // which has more to read
    press('Date')
  })
  await expect(page.getByText('Click where the date goes')).toBeVisible()
  await savedSignatures(page) // by then the signatures have been read too
  await expect(page.getByText('Click where the date goes')).toBeVisible()
  await expect(page.getByText('Click where your signature goes')).toHaveCount(0)
})

test('an answer there was no room to keep is used all the same, and kept with the next one', async ({ page }) => {
  await canFillUp(page)
  await open(page, 'No room', await pdf(1))
  const answer = page.getByRole('dialog', { name: "What's your email?" }).getByLabel('Email')
  const hint = page.getByText('Click where your email goes')
  await chooseTool(page, 'Email')
  await answer.fill('old@example.com')
  await page.keyboard.press('Enter')
  await expect(region(page)).toBeFocused()
  await page.evaluate(() => Object.assign(window, { full: true }))
  await page.getByRole('button', { name: 'Change' }).click()
  await answer.fill('new@example.com')
  await page.keyboard.press('Enter')
  await expect(region(page)).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(hint).toHaveCount(0)
  await page.evaluate(() => Reflect.deleteProperty(window, 'full'))

  await chooseTool(page, 'Email')
  await expect(hint).toBeVisible()
  await page.mouse.click(500, 300)
  await expect(named(page, 'Email, page 1: new@example.com')).toBeFocused()
  await chooseTool(page, 'Company')
  await page.getByRole('dialog', { name: "What's your company called?" }).getByLabel('Company').fill('Ink & Co')
  await page.keyboard.press('Enter')
  await expect(region(page)).toBeFocused()
  await page.reload()
  await expect(tool(page)).toBeEnabled()
  await chooseTool(page, 'Email')
  await expect(hint).toBeVisible()
  await page.mouse.click(500, 400)
  await expect(named(page, 'Email, page 1: new@example.com')).toHaveCount(2)
})

test('an email is asked for once, and Change asks again', async ({ page }) => {
  await open(page, 'Details', await pdf(1))
  const asked = page.getByRole('dialog', { name: "What's your email?" })
  const answer = asked.getByLabel('Email')
  await chooseTool(page, 'Email')
  await answer.fill('zoe@example.com')
  await page.keyboard.press('Enter')
  await expect(asked).toBeHidden()
  await expect(region(page)).toBeFocused()
  await page.mouse.click(500, 300)
  await expect(named(page, 'Email, page 1: zoe@example.com')).toBeFocused()
  await saved(page)

  await page.reload()
  await expect(tool(page)).toBeEnabled()
  await chooseTool(page, 'Email')
  await page.getByRole('button', { name: 'Change' }).click()
  await expect(answer).toHaveValue('zoe@example.com')
  await answer.fill('ink@example.com')
  await asked.getByRole('button', { name: 'Continue' }).click()
  await expect(asked).toBeHidden()
  await expect(region(page)).toBeFocused() // the dialog hands it over a moment after it goes
  await page.mouse.click(500, 400)
  await expect(named(page, 'Email, page 1: ink@example.com')).toBeFocused()
  await expect(named(page, 'Email, page 1: zoe@example.com')).toBeVisible() // what is placed already stays as it is

  // Nothing is placed until there is an answer.
  const company = page.getByRole('dialog', { name: "What's your company called?" })
  await chooseTool(page, 'Company')
  await company.getByLabel('Company').fill('  ')
  await page.keyboard.press('Enter')
  await expect(company).toBeVisible()
  await company.getByRole('button', { name: 'Cancel' }).click()
  await expect(company).toBeHidden()
  await expect(page.getByRole('button', { name: 'Company', exact: true })).toBeFocused()
  await expect(page.getByText('Click where your company goes')).toHaveCount(0)
})

test('what a field says is typed in its properties, as one step to undo, and is never blank', async ({ page }) => {
  await open(page, 'Typing', await pdf(1))
  await chooseTool(page, 'Title')
  await page.getByLabel('Job title', { exact: true }).fill('Baker')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toBeHidden()
  await page.mouse.click(500, 300)
  await expect(named(page, 'Title, page 1: Baker')).toBeFocused()

  const text = properties(page).getByLabel('Text')
  await text.press('End')
  await text.pressSequentially(' and cook')
  await expect(named(page, 'Title, page 1: Baker and cook')).toBeVisible()
  await text.fill(' ')
  await expect(text).toHaveValue(' ')
  await expect(named(page, 'Title, page 1: Baker and cook')).toBeVisible()
  await text.blur()
  await expect(text).toHaveValue('Baker and cook')
  await saved(page)
  await text.focus()
  await page.keyboard.press('Control+z')
  await expect(named(page, 'Title, page 1: Baker')).toBeVisible()
  await expect(text).toHaveValue('Baker')

  // The next one says what the profile does.
  await chooseTool(page, 'Title')
  await expect(page.getByText('Click where your title goes')).toBeVisible()
  await page.mouse.click(500, 400)
  await expect(named(page, 'Title, page 1: Baker')).toHaveCount(2)
})

// Several at once, and faster ways to place (D54).

const dates = (page: Page) => page.getByRole('button', { name: /^Date, page 1: 7 Sep 2026/ })
const isChosen = (item: Locator, chosen = true) => expect(item).toHaveAttribute('aria-pressed', String(chosen))
async function placeDate(page: Page, x: number, y: number) {
  await chooseTool(page, 'Date')
  await expect(page.getByText('Click where the date goes')).toBeVisible()
  await page.mouse.click(x, y)
}
/** Presses at one point, moves to the next and lets go there. */
async function dragAlong(page: Page, ...points: number[][]) {
  await page.mouse.move(points[0][0], points[0][1])
  await page.mouse.down()
  for (const [x, y] of points.slice(1)) await page.mouse.move(x, y, { steps: 6 })
  await page.mouse.up()
}

test('several are chosen with Shift, a marquee or the keys, and move and line up as one step', async ({ page }) => {
  await page.clock.setFixedTime(new Date(2026, 8, 7, 12))
  await open(page, 'Several', await pdf(1))
  await placeDate(page, 450, 250)
  await placeDate(page, 620, 380)
  const [first, second] = [dates(page).nth(0), dates(page).nth(1)]
  await expect(second).toBeFocused()
  const [a, b] = [await middle(first), await middle(second)]

  await first.click({ modifiers: ['Shift'] })
  await isChosen(first)
  await isChosen(second)
  const bar = page.getByRole('group', { name: '2 items' })
  await expect(bar).toBeVisible()
  await expect(page.getByText('2 chosen')).toBeAttached()

  // Dragging one moves both, and one undo takes them back.
  await dragAlong(page, a, [a[0] + 60, a[1] + 40])
  await expect.poll(() => middle(first)).toEqual(near([a[0] + 60, a[1] + 40]))
  await expect.poll(() => middle(second)).toEqual(near([b[0] + 60, b[1] + 40]))
  await page.keyboard.press('Control+z')
  await expect.poll(() => middle(first)).toEqual(near(a))
  await expect.poll(() => middle(second)).toEqual(near(b))

  await first.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
  const left = (await boxOf(first)).x
  await bar.getByRole('button', { name: 'Align left' }).click()
  await expect.poll(async () => (await boxOf(second)).x).toBeCloseTo(left, 0)
  expect((await boxOf(first)).x).toBeCloseTo(left, 0)
  await page.keyboard.press('Control+z')
  await expect.poll(() => middle(second)).toEqual(near(b))

  // Shift-click takes one out again, and a click on the page lets go of the rest.
  await first.click({ modifiers: ['Shift'] })
  await isChosen(first, false)
  await isChosen(second)
  await expect(page.getByRole('group', { name: 'Date', exact: true })).toBeVisible()
  await page.mouse.click(400, 600)
  await isChosen(second, false)
  await expect(page.getByRole('group', { name: 'Date', exact: true })).toHaveCount(0)

  // A marquee from an empty part of the page chooses what it touches.
  await dragAlong(page, [a[0] - 90, a[1] - 40], b)
  await isChosen(first)
  await isChosen(second)
  await page.mouse.click(400, 600)
  await dragAlong(page, [a[0] - 90, a[1] - 40], a)
  await isChosen(first)
  await isChosen(second, false)
  await expect(first).toBeFocused() // so the keys act on what it chose

  // Without a mouse: Ctrl+A, then Shift+Enter takes out the one in focus.
  await page.keyboard.press('Escape')
  await expect(region(page)).toBeFocused()
  await page.keyboard.press('Control+a')
  await isChosen(first)
  await isChosen(second)
  await expect(first).toBeFocused()
  await page.keyboard.press('Shift+Enter')
  await isChosen(first, false)
  await isChosen(second)
  // The keys act on what is chosen, not on the one just taken out.
  await page.keyboard.press('Delete')
  await expect(dates(page)).toHaveCount(1)
  expect(await middle(dates(page))).toEqual(near(a))
})

test('Ctrl+D and Alt-drag copy, and the menu orders, locks and deletes', async ({ page }) => {
  await page.clock.setFixedTime(new Date(2026, 8, 7, 12))
  await open(page, 'Copies', await pdf(1))
  await placeDate(page, 500, 300)
  const start = await middle(dates(page))
  // Not from a field, where Ctrl+D is the field's.
  await page.getByLabel('Format').focus()
  await page.keyboard.press('Control+d')
  await expect(dates(page)).toHaveCount(1)
  await dates(page).click()
  await page.keyboard.press('Control+d')
  await expect(dates(page)).toHaveCount(2)
  const copy = await middle(dates(page).nth(1))
  await expect(dates(page).nth(1)).toBeFocused()
  await isChosen(dates(page).nth(0), false)
  expect(copy).toEqual(near([start[0] + 40 / 3, start[1] + 40 / 3])) // 10 points

  // Alt as a drag begins leaves the one dragged, and moves a copy.
  await page.keyboard.down('Alt')
  await page.mouse.move(copy[0], copy[1])
  await page.mouse.down()
  await page.keyboard.up('Alt')
  await page.mouse.move(copy[0], copy[1] + 100, { steps: 6 })
  await page.mouse.up()
  await expect(dates(page)).toHaveCount(3)
  expect(await middle(dates(page).nth(1))).toEqual(near(copy))
  await expect.poll(() => middle(dates(page).nth(2))).toEqual(near([copy[0], copy[1] + 100]))
  await page.keyboard.press('Control+z')
  await expect(dates(page)).toHaveCount(2)

  // The first is under its copy, so it can only come forward.
  const menu = page.getByRole('menu')
  await dates(page).nth(0).click({ button: 'right', position: { x: 6, y: 6 } })
  await expect(menu.getByRole('menuitem', { name: 'Send back' })).toBeDisabled()
  await menu.getByRole('menuitem', { name: 'Bring forward' }).click()
  await expect(menu).toBeHidden()
  expect(await middle(dates(page).nth(1))).toEqual(near(start)) // drawn last, so over the copy
  await expect(dates(page).nth(1)).toBeFocused()
  await dates(page).nth(1).click({ button: 'right' })
  await expect(menu.getByRole('menuitem', { name: 'Bring forward' })).toBeDisabled()
  await expect(menu.getByRole('menuitem', { name: 'Send back' })).toBeEnabled()

  // Locked, it stays where it is until it is unlocked, and Ctrl+A leaves it out.
  await menu.getByRole('menuitem', { name: 'Lock' }).click()
  const locked = page.getByRole('button', { name: 'Date, page 1: 7 Sep 2026, locked' })
  await expect(locked).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Delete')
  await dragAlong(page, start, [start[0] + 50, start[1] + 50])
  expect(await middle(locked)).toEqual(near(start))
  await expect(page.getByRole('group', { name: 'Date', exact: true }).getByRole('button')).toHaveText(['Unlock'])
  await page.keyboard.press('Control+a')
  await isChosen(locked, false)
  await isChosen(dates(page).nth(0))
  // Chosen with another, dragging the locked one moves neither.
  const other = await middle(dates(page).nth(0))
  await locked.click({ modifiers: ['Shift'] })
  await isChosen(locked)
  await dragAlong(page, start, [start[0] + 50, start[1] + 50])
  expect(await middle(locked)).toEqual(near(start))
  expect(await middle(dates(page).nth(0))).toEqual(near(other))
  await locked.click()

  // The menu key opens it too, for what has the focus.
  await locked.focus()
  await page.keyboard.press('Shift+F10')
  await expect(menu.getByRole('menuitem', { name: 'Delete' })).toBeDisabled()
  await page.keyboard.press('ArrowDown')
  await expect(menu.getByRole('menuitem', { name: 'Unlock' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(menu).toBeHidden()
  await expect(locked).toHaveCount(0)
  await expect(dates(page).nth(1)).toBeFocused()
  await dates(page).nth(1).click({ button: 'right' })
  await menu.getByRole('menuitem', { name: 'Delete' }).click()
  await expect(dates(page)).toHaveCount(1)
  expect(await middle(dates(page))).toEqual(near(copy))
})

test('a tool dragged onto a page places its item where it is let go', async ({ page }) => {
  await page.clock.setFixedTime(new Date(2026, 8, 7, 12))
  await open(page, 'Rail', await pdf(1))
  const hint = page.getByText('Click where the date goes')
  await placeDate(page, 500, 300)
  const clicked = await middle(dates(page))
  const from = await middle(page.getByRole('region', { name: 'Tools' }).getByRole('button', { name: 'Date', exact: true }))

  const ghost = page.locator('[data-ghost]')
  await page.mouse.move(from[0], from[1])
  await page.mouse.down()
  await page.mouse.move(500, 420, { steps: 6 })
  await expect(ghost).toBeVisible()
  await page.mouse.up()
  await expect(ghost).toHaveCount(0)
  await expect(dates(page)).toHaveCount(2)
  await expect(dates(page).nth(1)).toBeFocused()
  expect(await middle(dates(page).nth(1))).toEqual(near([clicked[0], clicked[1] + 120]))
  await expect(hint).toHaveCount(0)

  // Let go on the tool, it is a click; off the document, or with Escape, nothing is placed.
  await dragAlong(page, from, [from[0], from[1] + 20], from)
  await expect(hint).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(hint).toHaveCount(0)
  await dragAlong(page, from, [640, 28])
  await page.mouse.move(from[0], from[1])
  await page.mouse.down()
  await page.mouse.move(500, 550, { steps: 6 })
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(hint).toHaveCount(0)
  await expect(dates(page)).toHaveCount(2)

  // With nothing to place yet, it asks, as a click does.
  await dragAlong(page, await middle(tool(page)), [500, 550])
  await expect(page.getByRole('dialog', { name: "What's your name?" })).toBeVisible()
})

test('a letter places its item in the middle, but not while typing', async ({ page }) => {
  await page.clock.setFixedTime(new Date(2026, 8, 7, 12))
  await open(page, 'Letters', await pdf(1))
  await expect(region(page)).toBeFocused()
  await page.keyboard.press('d')
  await expect(dates(page)).toBeFocused()
  const first = await middle(dates(page))
  expect(first).toEqual(near(await middle(region(page))))
  await page.keyboard.press('d') // not on top of the first, which would look as if nothing happened
  await expect(dates(page)).toHaveCount(2)
  expect(await middle(dates(page).nth(1))).toEqual(near([first[0] + 40 / 3, first[1] + 40 / 3]))

  await page.keyboard.press('j')
  const asked = page.getByRole('dialog', { name: "What's your job title?" })
  await asked.getByLabel('Job title').pressSequentially('Head of d')
  await page.keyboard.press('Enter')
  await expect(asked).toBeHidden()
  await page.keyboard.press('Enter')
  await expect(named(page, 'Title, page 1: Head of d')).toBeFocused()
  await properties(page).getByLabel('Text').press('End')
  await properties(page).getByLabel('Text').pressSequentially('esign')
  await expect(named(page, 'Title, page 1: Head of design')).toBeVisible()
  await expect(dates(page)).toHaveCount(2)
})

// Text, checkmarks and crosses (D65).

const writing = (page: Page) => page.locator('textarea[data-writing]')

test('text is typed where it goes, saved as it is typed, and is one step to undo', async ({ page }) => {
  await open(page, 'Notes', await pdf(1))
  await chooseTool(page, 'Text')
  await expect(page.getByText('Click where your text goes')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Change', exact: true })).toHaveCount(0)
  await page.mouse.click(600, 300)
  const box = writing(page)
  await expect(box).toBeFocused()
  await expect(box).toHaveAccessibleName('Text, page 1')

  // Letters that place things, and keys that move or delete them, are only text here.
  await box.pressSequentially('sdtvx')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Delete')
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await box.pressSequentially('two')
  await expect(box).toHaveValue('sdtv\ntwo')
  const [left, top] = await box.evaluate((area) => [area.getBoundingClientRect().left, area.getBoundingClientRect().top])
  await saved(page)
  expect(await storedItems(page)).toHaveLength(1)

  await page.keyboard.press('Escape')
  await expect(box).toHaveCount(0)
  const item = named(page, 'Text, page 1: sdtv two')
  await expect(item).toBeFocused()
  // It stays exactly where it was written, two lines of 12 points high.
  const shown = await item.getByText('sdtv').evaluate((face) => {
    const { left, top, height } = face.getBoundingClientRect()
    return [left, top, height]
  })
  expect(shown.slice(0, 2)).toEqual(near([left, top]))
  expect(shown[2]).toBeCloseTo(2 * 15 * (96 / 72), 0)

  await undo(page).click()
  await expect(item).toHaveCount(0)
  await expect(undo(page)).toBeDisabled()
  await page.getByRole('button', { name: 'Redo' }).click()
  await expect(item).toHaveCount(1)
})

test('text left empty is not there, and a click elsewhere or on another tool ends it', async ({ page }) => {
  await open(page, 'Empty', await pdf(1))
  await region(page).press('t')
  await expect(writing(page)).toBeFocused()
  await page.keyboard.type('  ')
  await page.mouse.click(600, 600)
  await expect(writing(page)).toHaveCount(0)
  await expect(undo(page)).toBeDisabled()

  await region(page).press('t')
  await page.keyboard.type('Kept')
  await page.mouse.click(600, 600)
  const item = named(page, 'Text, page 1: Kept')
  await expect(item).toBeVisible()
  await isChosen(item, false)

  // Emptied, it goes, and one undo brings back what it said.
  await item.dblclick()
  await expect(writing(page)).toHaveValue('Kept')
  await writing(page).fill('')
  await chooseTool(page, 'Text')
  await expect(writing(page)).toHaveCount(0)
  await expect(item).toHaveCount(0)
  await page.keyboard.press('Escape')
  await undo(page).click()
  await expect(item).toBeVisible()
})

test('text that is erased is gone at once, in the same step to undo', async ({ page }) => {
  await open(page, 'Erased', await pdf(1))
  await region(page).press('t')
  await page.keyboard.type('Oh')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Backspace')
  await saved(page)
  expect(await storedItems(page)).toHaveLength(0)
  await expect(undo(page)).toBeDisabled() // nothing has changed
  await page.keyboard.type('Kept')
  await page.keyboard.press('Escape')
  const item = named(page, 'Text, page 1: Kept')
  await expect(item).toBeFocused()

  await page.keyboard.press('Enter')
  for (let n = 0; n < 4; n++) await page.keyboard.press('Backspace')
  await saved(page)
  expect(await storedItems(page)).toHaveLength(0)
  await page.keyboard.type('New')
  await page.keyboard.press('Escape')
  await expect(named(page, 'Text, page 1: New')).toBeFocused()
  await undo(page).click()
  await expect(item).toBeVisible()
  await undo(page).click()
  await expect(item).toHaveCount(0)
  await expect(undo(page)).toBeDisabled()
})

// As on iOS, where a tap on a button or the page leaves the focus where it is.
test('text being written ends when it is undone, and when another is begun', async ({ page }) => {
  await open(page, 'No blur', await pdf(1))
  const press = (target: Locator, at?: [x: number, y: number]) =>
    target.evaluate((element, [clientX, clientY]) => void element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX, clientY })), at ?? [0, 0])
  await region(page).press('t')
  await page.keyboard.type('First')
  await expect(writing(page)).toHaveValue('First')
  await press(undo(page))
  await expect(writing(page)).toHaveCount(0)
  await expect(named(page, 'Text, page 1: First')).toHaveCount(0)
  await page.getByRole('button', { name: 'Redo' }).click()

  await named(page, 'Text, page 1: First').dblclick()
  await expect(writing(page)).toBeFocused()
  await press(page.getByRole('region', { name: 'Tools' }).getByRole('button', { name: 'Text', exact: true }))
  await expect(page.getByText('Click where your text goes')).toBeVisible()
  await press(page.locator('canvas[data-page="1"]'), [600, 500])
  await expect(writing(page)).toHaveValue('')
  await expect(writing(page)).toBeFocused()
  await page.keyboard.type('Second')
  await page.keyboard.press('Escape')
  await expect(named(page, 'Text, page 1: First')).toBeVisible()
  await expect(named(page, 'Text, page 1: Second')).toBeFocused()

  // A change of something other than its text, too: what is typed next would put it back.
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(writing(page)).toHaveValue('Second')
  await press(undo(page))
  await expect(writing(page)).toHaveCount(0)
  await expect(named(page, 'Text, page 1: Second')).toBeVisible()
})

test('a long line of text goes on below at the edge of the page, at the size it has', async ({ page }) => {
  await open(page, 'Long', await pdf(1))
  await chooseTool(page, 'Text')
  await page.mouse.click(600, 300)
  const words = 'All the furniture on the list was there, and nothing was broken or missing. '.repeat(3).trim()
  await page.keyboard.type(words)
  const text = await writing(page).inputValue()
  expect(text).toContain('\n')
  expect(text.replaceAll('\n', ' ')).toBe(words)

  // One more word in the middle leaves the caret after it.
  await writing(page).evaluate((area: HTMLTextAreaElement) => area.setSelectionRange(4, 4))
  await page.keyboard.type('very good and quite old ')
  await expect.poll(() => writing(page).evaluate((area: HTMLTextAreaElement) => area.selectionStart)).toBe(28)
  await page.keyboard.press('Escape')
  await expect(properties(page).getByLabel('Size', { exact: true })).toHaveValue('12')
  const [{ x, w }] = await storedItems(page)
  expect(x + w).toBeLessThanOrEqual(612)

  // The same in Properties.
  const field = properties(page).getByLabel('Text', { exact: true })
  await field.evaluate((area: HTMLTextAreaElement) => (area.focus(), area.setSelectionRange(4, 4)))
  await page.keyboard.type('truly and rather ')
  await expect(field).toHaveValue(/^All truly and rather very good/)
  await expect.poll(() => field.evaluate((area: HTMLTextAreaElement) => area.selectionStart)).toBe(21)
  await expect(properties(page).getByLabel('Size', { exact: true })).toHaveValue('12')
})

test('text from an input method breaks and is kept once it is composed', async ({ page }) => {
  await open(page, 'Composed', await pdf(1))
  const keys = await page.context().newCDPSession(page)
  const compose = (text: string) => keys.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
  const words = 'all of the furniture on the list was there '.repeat(3).trim()

  await chooseTool(page, 'Text')
  await page.mouse.click(500, 300)
  await compose(words)
  await expect(writing(page)).toHaveValue(words)
  await keys.send('Input.insertText', { text: words })
  await expect(writing(page)).toHaveValue(/\n/)
  await page.keyboard.press('Escape')
  const size = properties(page).getByLabel('Size', { exact: true })
  await expect(size).toHaveValue('12')
  const [before] = await storedItems(page)
  expect(before.x + before.w).toBeLessThanOrEqual(612)

  const field = properties(page).getByLabel('Text', { exact: true })
  await field.evaluate((area: HTMLTextAreaElement) => (area.focus(), area.setSelectionRange(0, 0)))
  await compose(words)
  await expect(field).toHaveValue(new RegExp(`^${words}`))
  await expect(size).toHaveValue('12')
  expect(await storedItems(page)).toEqual([before])
  await keys.send('Input.insertText', { text: words })
  await expect.poll(async () => (await storedItems(page))[0].h).toBeGreaterThan(before.h)
  const [after] = await storedItems(page)
  expect(after.x).toBe(before.x)
  expect(after.w).toBeLessThanOrEqual(612 - after.x)
  await expect(size).toHaveValue('12')
})

test('a word wider than the page is broken, and keeps its size', async ({ page }) => {
  await open(page, 'Address', await pdf(1))
  await chooseTool(page, 'Text')
  await page.mouse.click(600, 300)
  const address = `https://example.com/${'a-long-path/'.repeat(12)}`
  await page.keyboard.type(address)
  expect((await writing(page).inputValue()).replaceAll('\n', '')).toBe(address)
  expect(await writing(page).evaluate((area: HTMLTextAreaElement) => area.selectionStart === area.value.length)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(properties(page).getByLabel('Size', { exact: true })).toHaveValue('12')
  const [{ x, w }] = await storedItems(page)
  expect(x + w).toBeLessThanOrEqual(612)
})

test('text and what the profile fills in are changed in place, but not when locked', async ({ page }) => {
  await open(page, 'Again', await pdf(1))
  await chooseTool(page, 'Title')
  await page.getByLabel('Job title', { exact: true }).fill('Baker')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toBeHidden()
  await page.mouse.click(600, 300)
  await expect(named(page, 'Title, page 1: Baker')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(writing(page)).toHaveValue('Baker')
  await writing(page).pressSequentially(' and cook')
  await page.keyboard.press('Enter') // it is one line, so this ends it
  const item = named(page, 'Title, page 1: Baker and cook')
  await expect(item).toBeFocused()

  await page.getByRole('button', { name: 'Edit text' }).click()
  await writing(page).fill('Chef')
  await page.keyboard.press('Escape')
  await expect(named(page, 'Title, page 1: Chef')).toBeFocused()
  await undo(page).click()
  await expect(item).toBeVisible()

  await page.getByRole('button', { name: 'Lock', exact: true }).first().click()
  await page.getByRole('button', { name: /^Title, page 1: Baker and cook, locked/ }).dblclick()
  await expect(writing(page)).toHaveCount(0)
})

// Suggested spots.

const contract = (name: string) => readFileSync(new URL(`../fixtures/contracts/${name}.pdf`, import.meta.url))
const suggestions = (page: Page) => page.getByRole('status').filter({ hasText: /fill|look/ })
const spots = (page: Page) => page.locator('[data-spot]')

test('fills in every suggested spot at once, asking once for each thing, as one step to undo', async ({ page }) => {
  await page.clock.setFixedTime(new Date(2026, 8, 7, 12))
  await open(page, 'NDA', contract('01-mutual-nda'))
  await chooseTool(page, 'Suggest spots')
  await expect(suggestions(page)).toContainText('8 places to fill in, on page 2. Choose yours, or fill them all.')
  await expect(spots(page)).toHaveCount(8)
  await expect(spots(page).first()).toBeInViewport({ ratio: 1 })

  await page.getByRole('button', { name: 'Fill all' }).click()
  await answerName(page, 'Zoe Ink')
  await draw(page)
  await pad(page).getByRole('button', { name: 'Use signature' }).click()
  const title = page.getByRole('dialog', { name: "What's your job title?" })
  await expect(title).toBeVisible()
  await expect(placed(page, 2)).toHaveCount(0) // not before everything is known
  await title.getByRole('button', { name: 'Skip' }).click()
  await expect(suggestions(page)).toContainText('2 places to fill in, on page 2.')
  await expect(spots(page).first()).toBeFocused()

  const filled = async () => {
    await expect(placed(page, 2)).toHaveCount(2)
    await expect(named(page, 'Date, page 2: 7 Sep 2026')).toHaveCount(2)
    await expect(named(page, 'Name, page 2: Zoe Ink')).toHaveCount(2)
    for (const one of await placed(page, 2).all()) expect(Math.max(...(await pictureSize(one)))).toBeGreaterThan(100)
  }
  await filled()
  await undo(page).click()
  await expect(spots(page)).toHaveCount(8)
  await expect(undo(page)).toBeDisabled()
  await page.getByRole('button', { name: 'Redo', exact: true }).click()
  await filled()
  await saved(page)

  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(finishDialog(page)).toContainText("2 suggested places are still empty, on page 2. That's fine if someone else fills them in.")
  await finishDialog(page).getByRole('button', { name: 'Cancel' }).click()
  await page.reload()
  await region(page).evaluate((element) => (element.scrollTop = element.scrollHeight))
  await filled()
})

test('fills in one suggested spot where it is, and cancelling fills in none', async ({ page }) => {
  await page.clock.setFixedTime(new Date(2026, 8, 7, 12))
  await open(page, 'Offer', contract('04-offer-letter'))
  await chooseTool(page, 'Suggest spots')
  await expect(spots(page)).toHaveCount(4)
  const date = named(page, 'Fill in: Date, page 2')
  const spot = await boxOf(date)
  await date.click()
  const item = named(page, 'Date, page 2: 7 Sep 2026')
  const words = await boxOf(item.getByText('7 Sep 2026'))
  expect(words.x).toBeCloseTo(spot.x, 0)
  expect(words.y + words.height).toBeCloseTo(spot.y + spot.height, 0)
  await expect(spots(page)).toHaveCount(3)
  await expect(page.locator('[data-spot]:focus')).toHaveCount(1)

  const email = page.getByRole('dialog', { name: "What's your email?" })
  await named(page, 'Fill in: Email, page 2').click()
  await email.getByRole('button', { name: 'Cancel' }).click()
  await expect(email).toBeHidden()
  await expect(spots(page)).toHaveCount(3)
  await page.getByRole('button', { name: 'Fill all' }).click()
  await answerName(page, 'Zoe Ink')
  await expect(pad(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(pad(page)).toBeHidden()
  await expect(spots(page)).toHaveCount(3)

  // The signature can be left out too, for the rest to be filled in.
  await page.getByRole('button', { name: 'Fill all' }).click()
  await pad(page).getByRole('button', { name: 'Skip' }).click()
  await email.getByRole('button', { name: 'Skip' }).click()
  await expect(named(page, 'Name, page 2: Zoe Ink')).toBeVisible()
  await expect(spots(page)).toHaveCount(2)
  await undo(page).click()
  await expect(spots(page)).toHaveCount(3)

  // It goes in the spot, and the tool chosen next is still placed by hand.
  await named(page, 'Fill in: Email, page 2').click()
  await email.getByLabel('Email').fill('zoe@example.com')
  await page.keyboard.press('Enter')
  await expect(named(page, 'Email, page 2: zoe@example.com')).toBeVisible()
  await chooseTool(page, 'Email')
  await expect(page.getByText('Click where your email goes')).toBeVisible()
  await expect(spots(page)).toHaveCount(0) // out of the way
  await page.keyboard.press('Escape')
  await expect(spots(page)).toHaveCount(2)
  await suggestions(page).getByRole('button', { name: 'Done' }).click()
  await expect(spots(page)).toHaveCount(0)
  await expect(region(page)).toBeFocused()
})

test('suggested spots are found and filled in on a page that is turned', async ({ page }) => {
  await page.clock.setFixedTime(new Date(2026, 8, 7, 12))
  const doc = await PDFDocument.create()
  const turned = doc.addPage([612, 792])
  turned.setRotation(degrees(90))
  turned.drawText('Date: ____________________', { x: 300, y: 200, size: 12, rotate: degrees(90) }) // level, as shown
  await open(page, 'Turned form', Buffer.from(await doc.save()))
  await chooseTool(page, 'Suggest spots')
  await expect(suggestions(page)).toContainText('1 place to fill in, on page 1. Choose yours.')
  const spot = await boxOf(spots(page))
  const { x } = await boxOf(pageOne(page))
  expect(spot.x).toBeGreaterThan(x)
  expect(spot.width).toBeGreaterThan(spot.height * 3)
  await spots(page).click()
  const words = await boxOf(named(page, 'Date, page 1: 7 Sep 2026').getByText('7 Sep 2026'))
  expect(words.x).toBeCloseTo(spot.x, 0)
  expect(words.y + words.height).toBeCloseTo(spot.y + spot.height, 0)
  await expect(suggestions(page)).toContainText('Every suggested place is filled in.')
})

/** Lets a page's text be held back, by setting `held` on the window. */
const holdText = (page: Page) =>
  page.addInitScript(() => {
    const { read } = ReadableStreamDefaultReader.prototype
    ReadableStreamDefaultReader.prototype.read = function () {
      return 'held' in window ? new Promise(() => {}) : read.call(this)
    }
  })

test('looking for places to fill in can be cancelled, and says what it could not read or find', async ({ page }) => {
  await holdText(page)
  await open(page, 'Plain', await pdf(2))
  const suggest = page.getByRole('button', { name: 'Suggest spots', exact: true })
  await page.evaluate(() => Object.assign(window, { held: true }))
  await suggest.click()
  await expect(suggest).toHaveAttribute('aria-pressed', 'true')
  await expect(suggestions(page)).toContainText('Looking for places to fill in…')
  await suggestions(page).getByRole('button', { name: 'Cancel' }).click()
  await expect(suggest).toHaveAttribute('aria-pressed', 'false')
  await expect(suggestions(page)).toHaveCount(0)

  await suggest.click()
  await expect(suggestions(page)).toContainText("OpenInk couldn't look through pages 1–2.", { timeout: 15_000 })
  await expect(suggestions(page)).not.toContainText('found')
  await page.evaluate(() => Reflect.deleteProperty(window, 'held'))
  await suggest.click()
  await suggest.click() // and what couldn't be read is tried again
  await expect(suggestions(page)).toContainText('No places to fill in were found. You can still put anything anywhere.')
})

test('spots found stay while it looks again, and a page with too much on it is named', async ({ page }) => {
  await holdText(page)
  const doc = await PDFDocument.create()
  doc.addPage([612, 792]).drawText('Date: ____________________', { x: 72, y: 600, size: 12 })
  const full = doc.addPage([612, 792])
  full.drawText('Name:', { x: 72, y: 600, size: 12 })
  for (let n = 0; n < 5001; n++) full.drawLine({ start: { x: 72, y: n / 10 }, end: { x: 200, y: n / 10 } })
  doc.addPage([612, 792]).drawText(`${'x'.repeat(1000)} Date: ____________________`, { x: 72, y: 600, size: 1 }) // past where a line is read to
  await open(page, 'Full', Buffer.from(await doc.save()))
  await chooseTool(page, 'Check')
  await expect(page.getByText('Click where the check goes')).toBeVisible()
  await page.mouse.click(700, 400)
  await expect(named(page, 'Checkmark, page 1')).toBeFocused()
  const finish = page.getByRole('button', { name: 'Finish', exact: true })
  const warnsOfSpots = async (warns: boolean) => {
    await finish.click()
    await expect(finishDialog(page)).toBeVisible()
    await expect(finishDialog(page).getByText('1 suggested place is still empty, on page 1.')).toHaveCount(warns ? 1 : 0)
    await finishDialog(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(finishDialog(page)).toBeHidden()
  }
  await warnsOfSpots(false) // as the tool wasn't used

  const suggest = page.getByRole('button', { name: 'Suggest spots', exact: true })
  await suggest.click()
  await expect(suggestions(page)).toContainText("1 place to fill in, on page 1. Choose yours. OpenInk couldn't look through pages 2–3.")
  await suggestions(page).getByRole('button', { name: 'Done' }).click()
  await page.evaluate(() => Object.assign(window, { held: true }))
  await suggest.click()
  await expect(suggestions(page)).toContainText('Looking for places to fill in…')
  await warnsOfSpots(true)
  await suggestions(page).getByRole('button', { name: 'Cancel' }).click()
  await warnsOfSpots(true)
})

test('text has a font and a size of its own', async ({ page }) => {
  await open(page, 'Fonts', await pdf(1))
  await chooseTool(page, 'Text')
  await page.mouse.click(600, 300)
  await page.keyboard.type('Quite wide words')
  await page.keyboard.press('Escape')
  const item = named(page, 'Text, page 1: Quite wide words')
  const size = properties(page).getByLabel('Size', { exact: true })
  await expect(size).toHaveValue('12')
  const face = item.getByText('Quite wide words')
  const plain = await boxOf(face)

  await size.fill('24')
  const large = await boxOf(face)
  expect([large.width, large.height]).toEqual(near([plain.width * 2, plain.height * 2]))
  await size.fill('2') // too small to read, so it isn't used
  expect((await boxOf(face)).height).toBeCloseTo(large.height, 0)
  await size.blur()
  await expect(size).toHaveValue('24')
  await size.pressSequentially('1') // 241, which is too large
  await size.fill('30')
  await size.fill('36')
  await size.blur()
  await undo(page).click() // as one step
  await expect(size).toHaveValue('24')

  await properties(page).getByLabel('Font').selectOption('Handwriting')
  await expect(face).toHaveCSS('font-family', /Caveat/)
  await expect(size).toHaveValue('24')
  // The box is as wide as the words, in either font.
  const [across, box] = await face.evaluate((face) => {
    const range = document.createRange()
    range.selectNodeContents(face)
    return [range.getBoundingClientRect().width, face.getBoundingClientRect().width]
  })
  expect(across).toBeCloseTo(box, 0)

  // Another line leaves the size as it was.
  await properties(page).getByRole('textbox', { name: 'Text' }).fill('Quite wide words\nand more')
  await expect(size).toHaveValue('24')
})

test('a checkmark and a cross are placed where they are put, and are in the finished PDF', async ({ page }) => {
  await open(page, 'Boxes', await pdf(1))
  await chooseTool(page, 'Check')
  await expect(page.getByText('Click where the check goes')).toBeVisible()
  await page.mouse.click(500, 300)
  await expect(named(page, 'Checkmark, page 1')).toBeFocused()
  expect(await middle(named(page, 'Checkmark, page 1').locator('svg'))).toEqual(near([500, 300]))
  await page.keyboard.press('x')
  await expect(named(page, 'Cross, page 1')).toBeFocused()
  await chooseTool(page, 'Text')
  await page.mouse.click(500, 420)
  await page.keyboard.type('First line')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Second line')
  await page.keyboard.press('Escape')
  const { buffer } = await finish(page, async (dialog) => {
    await expect(dialog).toContainText('1 checkmark')
    await expect(dialog).toContainText('1 cross')
    await dialog.getByRole('checkbox', { name: 'Flatten' }).uncheck()
  })
  const form = (await PDFDocument.load(buffer)).getForm()
  const texts = form.getFields().filter((field) => field instanceof PDFTextField)
  expect(texts.map((field) => [field.getText(), field.isMultiline()])).toEqual([['First line\nSecond line', true]])
})

// Whiteout, highlight, images and drawing on the page (D67).

/** The colours at these points of page 1, given in points from its top left. */
async function colorsAt(page: Page, ...points: [x: number, y: number][]) {
  const { x, y } = await boxOf(pageOne(page))
  const shot = await page.screenshot()
  return page.evaluate(
    async ({ base64, places }) => {
      const image = new Image()
      image.src = `data:image/png;base64,${base64}`
      await image.decode()
      const context = new OffscreenCanvas(image.width, image.height).getContext('2d', { willReadFrequently: true })!
      context.drawImage(image, 0, 0)
      return places.map(([x, y]) => [...context.getImageData(x, y, 1, 1).data.slice(0, 3)])
    },
    { base64: shot.toString('base64'), places: points.map(([left, top]) => [Math.round(x + (left * 4) / 3), Math.round(y + (top * 4) / 3)]) },
  )
}
const about = (...color: number[]) => color.map((value) => expect.closeTo(value, -1))
const BLACK = about(0, 0, 0)
const WHITE = about(255, 255, 255)
const YELLOW = about(255, 233, 92)

/** Two black bars, at 100 and 200 points from the top, from 200 to 400 across. */
async function bars() {
  const doc = await PDFDocument.create()
  const sheet = doc.addPage([612, 792])
  for (const top of [100, 200]) sheet.drawRectangle({ x: 200, y: 792 - top - 20, width: 200, height: 20 })
  return Buffer.from(await doc.save())
}

test('a highlight lets the page show through and whiteout covers it, on screen and in the finished PDF', async ({ page }) => {
  await open(page, 'Bars', await bars())
  const { x, y } = await boxOf(pageOne(page))
  const drag = (...points: number[][]) => dragAlong(page, ...points.map(([left, top]) => [x + (left * 4) / 3, y + (top * 4) / 3]))
  await chooseTool(page, 'Highlight')
  await expect(page.getByText('Click or drag where the highlight goes')).toBeVisible()
  await drag([300, 130], [190, 90]) // from any corner
  await expect(named(page, 'Highlight, page 1')).toBeFocused()
  await chooseTool(page, 'Whiteout')
  await drag([190, 190], [300, 230])
  await expect(named(page, 'Whiteout, page 1')).toBeFocused()
  await saved(page)
  const [highlight, whiteout] = await storedItems(page)
  expect(highlight).toMatchObject({ x: expect.closeTo(190, 0), y: expect.closeTo(90, 0), w: expect.closeTo(110, 0), h: expect.closeTo(40, 0) })
  expect(whiteout).toMatchObject({ x: expect.closeTo(190, 0), y: expect.closeTo(190, 0), w: expect.closeTo(110, 0), h: expect.closeTo(40, 0) })
  await expect(properties(page)).toContainText("Covers what's underneath. It doesn't delete it.")

  const looks = () => colorsAt(page, [250, 95], [250, 110], [350, 110], [250, 210], [350, 210])
  const right = [YELLOW, BLACK, BLACK, WHITE, BLACK]
  await page.mouse.click(x + 400, y + 500) // nothing chosen, and nothing under the pointer
  await expect(page.locator('[data-chosen]')).toHaveCount(0)
  await expect.poll(looks).toEqual(right)

  const { name, buffer } = await finish(page, async (dialog) => {
    await expect(dialog).toContainText('1 highlight')
    await expect(dialog).toContainText('1 whiteout')
  })
  await page.goto('/')
  await choose(page, name, buffer)
  await expect(pageOne(page)).toBeVisible()
  await expect.poll(looks).toEqual(right)
})

test('a cover is placed with a click too, in one step to undo, and its size and colour are changed beside it', async ({ page }) => {
  await open(page, 'Cover', await bars())
  await chooseTool(page, 'Highlight')
  await page.mouse.click(600, 500)
  const item = named(page, 'Highlight, page 1')
  await expect(item).toBeFocused()
  const cover = item.locator('[data-cover]')
  expect(await middle(cover)).toEqual(near([600, 500]))
  await properties(page).getByLabel('Width').fill('60')
  await properties(page).getByLabel('Height').fill('30')
  await expect.poll(async () => (await boxOf(cover)).width).toBeCloseTo(80, 0)
  expect((await boxOf(cover)).height).toBeCloseTo(40, 0)
  await properties(page).getByTitle('Pink').click()
  await expect(cover).toHaveCSS('background-color', 'rgb(255, 194, 221)')

  // A corner gives it any shape.
  await pull(page, 'bottom-right', [100, 0])
  await page.mouse.up()
  await expect.poll(async () => (await boxOf(cover)).width).toBeCloseTo(180, 0)
  expect((await boxOf(cover)).height).toBeCloseTo(40, 0)

  // Escape while it is dragged out leaves nothing.
  await chooseTool(page, 'Whiteout')
  await page.mouse.move(500, 300)
  await page.mouse.down()
  await page.mouse.move(600, 350, { steps: 5 })
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(page.getByText('Click or drag')).toBeHidden()
  await expect(named(page, 'Whiteout, page 1')).toHaveCount(0)
  for (const _ of ['resized', 'pink', 'height', 'width', 'placed']) await undo(page).click()
  await expect(item).toHaveCount(0)
})

test('an image keeps its colours, is asked for again when it cannot be read, and is in the finished PDF', async ({ page }) => {
  await open(page, 'Logo', await pdf(1))
  const picture = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(400, 200)
    const context = canvas.getContext('2d')!
    context.fillStyle = '#c81e1e'
    context.fillRect(0, 0, 200, 200) // the other half is clear
    return [...new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer())]
  })
  const give = async (buffer: Buffer) => {
    const choosing = page.waitForEvent('filechooser')
    await chooseTool(page, 'Image')
    await (await choosing).setFiles({ name: 'logo.png', mimeType: 'image/png', buffer })
  }
  await give(Buffer.from('not a picture'))
  const problem = page.getByText("OpenInk can't read that picture. Try a PNG or a JPEG.")
  await expect(problem).toBeVisible()
  await give(Buffer.from(picture))
  await expect(problem).toBeHidden()
  await expect(page.getByText('Click where the image goes')).toBeVisible()
  const { x, y } = await boxOf(pageOne(page))
  await page.mouse.click(x + 400, y + 400) // 300 points across and down
  const item = named(page, 'Image, page 1')
  await expect(item).toBeFocused()
  const { width, height } = await boxOf(item.locator('img'))
  expect(width / height).toBeCloseTo(2, 1)
  await expect(named(page, 'Change')).toHaveCount(0) // that is for a saved signature
  await saved(page)
  await page.reload()
  await expect(item.locator('img')).toBeVisible()

  // A long thin one keeps its shape.
  const banner = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(1600, 10)
    canvas.getContext('2d')!.fillRect(0, 0, 1600, 10)
    return [...new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer())]
  })
  await give(Buffer.from(banner))
  await expect(page.getByText('Click where the image goes')).toBeVisible()
  await page.mouse.click(x + 400, y + 150)
  await expect(item).toHaveCount(2)
  await saved(page)
  const { w, h } = (await storedItems(page))[1]
  expect(w / h).toBeCloseTo(160, 0)
  await page.keyboard.press('Delete')
  await expect(item).toHaveCount(1)

  const { name, buffer } = await finish(page, async (dialog) => expect(dialog).toContainText('1 image'))
  await page.goto('/')
  await choose(page, name, buffer)
  await expect(pageOne(page)).toBeVisible()
  await expect.poll(() => colorsAt(page, [250, 300], [350, 300])).toEqual([about(200, 30, 30), WHITE])
})

test('drawing on the page goes on until Done, each line one step to undo, and is in the finished PDF', async ({ page }) => {
  await open(page, 'Notes', await pdf(1))
  const { x, y } = await boxOf(pageOne(page))
  const line = (...points: number[][]) => dragAlong(page, ...points.map(([left, top]) => [x + (left * 4) / 3, y + (top * 4) / 3]))
  await chooseTool(page, 'Draw')
  await expect(page.getByText('Draw on the page.')).toBeVisible()
  await line([200, 300], [300, 300])
  await line([200, 330], [300, 330])
  await line([250, 360], [300, 360])
  const item = named(page, 'Drawing, page 1')
  await expect(item).toHaveCount(1)
  const drawn = () => item.locator('path').getAttribute('d').then((path) => path!.split('M').length - 1)
  expect(await drawn()).toBe(3)
  await undo(page).click()
  await expect.poll(drawn).toBe(2)
  await line([200, 360], [300, 360])
  await expect.poll(drawn).toBe(3)
  await named(page, 'Done').click()
  await expect(page.getByText('Draw on the page.')).toBeHidden()
  await expect(region(page)).toBeFocused()
  await line([200, 420], [300, 420]) // draws nothing now
  expect(await drawn()).toBe(3)

  // Chosen again it is an item like any other, and the next drawing is another one.
  await item.click()
  await properties(page).getByTitle('Blue').click()
  await chooseTool(page, 'Draw')
  await line([200, 390], [300, 390])
  await page.keyboard.press('Escape')
  await expect(item).toHaveCount(2)
  await saved(page)
  await page.reload()
  await expect(item).toHaveCount(2)

  const { name, buffer } = await finish(page, async (dialog) => expect(dialog).toContainText('2 drawings'))
  await page.goto('/')
  await choose(page, name, buffer)
  await expect(pageOne(page)).toBeVisible()
  await expect
    .poll(async () => (await colorsAt(page, [250, 300], [250, 330], [250, 360], [250, 420], [250, 390])).map(([red]) => red < 128))
    .toEqual([true, true, true, false, true])
})

test('a palm on the screen neither ends a line nor joins it, and each page has one drawing', async ({ page }) => {
  await open(page, 'Notes', await pdf(2))
  await chooseTool(page, 'Draw')
  const { x, y } = await boxOf(region(page))
  const line = async (top: number, meanwhile = async () => {}) => {
    await page.mouse.move(x + 300, y + top)
    await page.mouse.down()
    await page.mouse.move(x + 400, y + top, { steps: 5 })
    await meanwhile()
    await page.mouse.move(x + 500, y + top, { steps: 5 })
    await page.mouse.up()
  }
  const palm = () =>
    page.evaluate(
      ({ clientX, clientY }) => {
        const sheet = document.elementFromPoint(clientX, clientY)!
        for (const type of ['pointerdown', 'pointermove', 'pointercancel']) {
          sheet.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 99, pointerType: 'touch', isPrimary: true, clientX, clientY }))
        }
      },
      { clientX: x + 350, clientY: y + 300 },
    )
  const strokes = async (number: number) => {
    const paths = await page.getByRole('button', { name: `Drawing, page ${number}` }).locator('path').evaluateAll((all) => all.map((path) => path.getAttribute('d')!))
    return paths.map((path) => path.split('M').length - 1)
  }
  await line(100, palm)
  await expect.poll(() => strokes(1)).toEqual([1])
  await saved(page)
  const [drawn] = await storedItems(page)
  expect(drawn.h).toBeCloseTo(2, 0) // as straight as it was drawn
  expect(drawn.w).toBeGreaterThan(140)

  await page.mouse.wheel(0, 900)
  await expect(page.getByText('Page 2 of 2')).toBeVisible()
  await line(200)
  await expect.poll(() => strokes(2)).toEqual([1])
  await page.mouse.wheel(0, -2000)
  await expect(page.getByText('Page 1 of 2')).toBeVisible()
  await line(200)
  await expect.poll(() => strokes(1)).toEqual([2])

  // A pen is meant even where a palm was down first, and the palm leaves no line.
  await page.evaluate(
    ([left, top]) => {
      const sheet = document.elementFromPoint(left, top)!
      Element.prototype.setPointerCapture = () => {} // the browser knows only real pointers
      const send = (type: string, pointerId: number, pointerType: string, across: number, down: number) =>
        sheet.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId, pointerType, isPrimary: true, clientX: left + across, clientY: top + down }))
      send('pointerdown', 98, 'touch', 0, 100)
      send('pointerdown', 97, 'pen', 0, 0)
      send('pointermove', 98, 'touch', 5, 100)
      for (const across of [20, 40, 60]) send('pointermove', 97, 'pen', across, 0)
      send('pointerup', 98, 'touch', 5, 100)
      send('pointerup', 97, 'pen', 60, 0)
    },
    [x + 300, y + 250],
  )
  await expect.poll(() => strokes(1)).toEqual([3])
  // It reaches down to the pen's line, and not to where the palm was.
  await expect.poll(async () => Math.max(...(await storedItems(page)).map(({ h }) => h))).toBeCloseTo(150 * 0.75 + 2, 0)
})

// Smart guides, and initials on every page (D55).

test('a drag snaps to the margin, a line of text and a blank, shows where, and Alt turns it off', async ({ page }) => {
  await page.clock.setFixedTime(new Date(2026, 8, 7, 12))
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const sheet = doc.addPage([612, 792])
  sheet.drawText('A line of words to sign over', { x: 200, y: 592, size: 12, font })
  sheet.drawText('______________', { x: 200, y: 492, size: 12, font })
  await open(page, 'Guides', Buffer.from(await doc.save()))
  const shown = await boxOf(pageOne(page))
  /** A point of the page as shown, in the window. */
  const at = (x: number, y: number) => [shown.x + (x * 4) / 3, shown.y + (y * 4) / 3]
  await placeDate(page, ...(at(400, 360) as [number, number])) // clear of every line, and of the hint at the foot
  const date = dates(page)
  const guides = page.locator('[data-guide]')

  // The button reaches 4 pixels past the item on each side, and grows a little while dragged: so from its middle.
  const rest = await boxOf(date)
  const [w, h] = [rest.width - 8, rest.height - 8]
  const edges = async () => {
    const { x, y, width, height } = await boxOf(date)
    return { left: x + width / 2 - w / 2, bottom: y + height / 2 + h / 2 }
  }
  /** Presses on the date and takes it to where its left and bottom would be these, without letting go. */
  const take = async (left: number, bottom: number) => {
    const now = await edges()
    const [x, y] = await middle(date)
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + left - now.left, y + bottom - now.bottom, { steps: 6 })
    return [x + left - now.left, y + bottom - now.bottom]
  }

  const [marginX] = at(72, 0)
  const [x, y] = await take(marginX + 3, (await edges()).bottom)
  await expect.poll(async () => (await edges()).left).toBeCloseTo(marginX, 0)
  await expect(guides).toHaveCount(1)
  await page.keyboard.down('Alt')
  await page.mouse.move(x, y + 0.5)
  await expect(guides).toHaveCount(0)
  await expect.poll(async () => (await edges()).left).toBeCloseTo(marginX + 3, 0)
  await page.keyboard.up('Alt')
  await page.mouse.move(x, y)
  await expect(guides).toHaveCount(1)
  await page.mouse.up()
  await expect(guides).toHaveCount(0)
  expect((await edges()).left).toBeCloseTo(marginX, 0)

  // Onto the words, only the bottom; onto a blank, its start too. The text was read as the first drag reached the page.
  for (const [line, left, blank] of [
    [200, 220, false],
    [300, 200, true],
  ] as const) {
    const [toLeft, toLine] = at(left, line)
    await take(toLeft + 3, toLine - 3)
    await expect.poll(async () => (await edges()).bottom).toBeCloseTo(toLine, 0)
    expect((await edges()).left).toBeCloseTo(blank ? toLeft : toLeft + 3, 0)
    await expect(guides).toHaveCount(blank ? 2 : 1)
    await page.mouse.up()
    await expect(guides).toHaveCount(0)
    expect((await edges()).bottom).toBeCloseTo(toLine, 0)
  }
})

test('initials go on every page once, at the same place, and one undo takes them back', async ({ page }) => {
  await open(page, 'Everywhere', await pdf())
  await page.getByRole('button', { name: 'Initials', exact: true }).click()
  await answerName(page)
  const dialog = page.getByRole('dialog', { name: 'Add your initials' })
  await dialog.getByRole('tab', { name: 'Type' }).click()
  await dialog.getByLabel('Your initials').fill('ZI')
  await dialog.getByRole('button', { name: 'Use initials' }).click()
  await expect(dialog).toBeHidden()
  await page.mouse.click(600, 500)
  const item = page.getByRole('button', { name: 'Initials, page 1' })
  await expect(item).toBeFocused()

  const add = properties(page).getByRole('button', { name: 'Add to every page' })
  const said = properties(page).getByRole('status')
  await add.click()
  await expect(said).toHaveText('Added to 2 pages.')
  await saved(page)
  const items = await storedItems(page)
  expect(items).toHaveLength(3)
  for (const copy of items) expect([copy.x, copy.y, copy.w, copy.h]).toEqual([items[0].x, items[0].y, items[0].w, items[0].h])
  await add.click()
  await expect(said).toHaveText('Every page already has these initials there.')
  expect(await storedItems(page)).toHaveLength(3)

  await undo(page).click()
  await expect.poll(async () => (await storedItems(page)).length).toBe(1)
  await expect(item).toBeVisible()
})

const finishDialog = (page: Page) => page.getByRole('dialog', { name: 'Finish and download' })
/** Finishes the open document and gives back the file it downloads. */
async function finish(page: Page, choose?: (dialog: Locator) => Promise<void>) {
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await choose?.(finishDialog(page))
  const submit = finishDialog(page).getByRole('button', { name: 'Finish and download' })
  await expect(submit).toHaveAttribute('aria-disabled', 'false')
  const email = finishDialog(page).getByLabel('Email')
  if (await email.isVisible()) {
    await finishDialog(page).getByLabel('Full name').fill('Jane Doe')
    await email.fill('jane@example.com')
  }
  const downloading = page.waitForEvent('download')
  await submit.click()
  const download = await downloading
  return { name: download.suggestedFilename(), buffer: readFileSync(await download.path()) }
}

/** Shows a page whole and gives back how dark it is, in squares of 8 by 8 pixels. */
async function darkness(page: Page, number: number) {
  await page.getByRole('navigation', { name: 'Pages' }).locator('canvas').nth(number - 1).click()
  const canvas = page.locator(`canvas[data-page="${number}"][data-drawn="worker"]`)
  await expect(canvas).toBeInViewport({ ratio: 1 })
  await page.evaluate(() => (document.activeElement as HTMLElement).blur())
  const { x, y, width, height } = await boxOf(canvas)
  // What says that a field can be filled in is not on the page.
  const style = '[data-field], [data-field] + svg { opacity: 0 }'
  const shot = await page.screenshot({ clip: { x: x + 2, y: y + 2, width: width - 4, height: height - 4 }, style })
  return page.evaluate(async (base64) => {
    const image = new Image()
    image.src = `data:image/png;base64,${base64}`
    await image.decode()
    const canvas = new OffscreenCanvas(Math.floor(image.width / 8), Math.floor(image.height / 8))
    const context = canvas.getContext('2d')!
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, 0, 0, canvas.width * 8, canvas.height * 8, 0, 0, canvas.width, canvas.height)
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
    return Array.from({ length: data.length / 4 }, (_, i) => 255 - data[i * 4])
  }, shot.toString('base64'))
}

const apartFrom = (one: number[], other: number[]) => one.reduce((sum, value, i) => sum + Math.abs(value - other[i]), 0)

/** Holds a page to what it looked like before, by how much of what was put on it differs. */
function expectSame(now: number[], was: number[], number: number, blank = was.map(() => 0)) {
  const total = apartFrom(was, blank)
  expect(total).toBeGreaterThan(4000) // a date alone is under 2000
  const apart = apartFrom(now, was) / total
  expect(apart, `page ${number}`).toBeLessThan(0.4) // up to 0.26 when right, 0.5 or more with a form field's text a point off
}

for (const flatten of [true, false]) test(`the finished PDF shows what was on screen, on turned, cropped, scaled and hostile pages${flatten ? '' : ', with form fields'}`, async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 1400 })
  const doc = await PDFDocument.create()
  for (const turn of [0, 90, 180, 270]) {
    const sheet = doc.addPage([612, 792])
    sheet.setCropBox(40, 60, 500, 640)
    sheet.setRotation(degrees(turn))
  }
  doc.addPage([306, 396]).node.set(PDFName.of('UserUnit'), doc.context.obj(2))
  // Leaves the page scaled and coloured, and a string open for whatever comes after it. Red isn't dark to darkness().
  const hostile = 'q\0 0.5 0 0 0.5 0 0 cm q\0 1 0 0 rg 100 100 300 60 re f /OpenInk0 Do (never closed'
  doc.addPage([612, 792]).node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(hostile)))
  await open(page, 'All ways', Buffer.from(await doc.save()))
  const pages = [1, 2, 3, 4, 5, 6]
  const strip = page.getByRole('navigation', { name: 'Pages' }).locator('canvas')
  for (const number of pages) {
    await strip.nth(number - 1).click()
    const canvas = page.locator(`canvas[data-page="${number}"][data-drawn="worker"]`)
    await expect(canvas).toBeInViewport({ ratio: 1 })
    if (number === 1) await drawSignature(page)
    else await tool(page).click()
    await expect(page.getByText('Click where')).toBeVisible()
    const { x, y, width, height } = await boxOf(canvas)
    await page.mouse.click(x + width * 0.3, y + height * 0.25)
    await placeDate(page, x + width * 0.7, y + height * 0.8)
    // Every way of drawing: lines in both fonts, and a mark.
    await chooseTool(page, 'Text')
    await page.mouse.click(x + width * 0.25, y + height * 0.55)
    await page.keyboard.type('Some words\nand more')
    await page.keyboard.press('Escape')
    if (number % 2) await properties(page).getByLabel('Font').selectOption('Handwriting')
    await chooseTool(page, 'Cross')
    await page.mouse.click(x + width * 0.75, y + height * 0.55)
    await expect(named(page, `Cross, page ${number}`)).toBeFocused()
  }
  await saved(page)
  await page.keyboard.press('Escape')
  await region(page).click({ position: { x: 5, y: 5 } })
  const before: number[][] = []
  for (const number of pages) before.push(await darkness(page, number))

  const { name, buffer } = await finish(page, async (dialog) => {
    if (!flatten) await dialog.getByRole('checkbox', { name: 'Flatten' }).uncheck()
  })
  expect(name).toBe('All ways - signed.pdf')
  const texts = (await PDFDocument.load(buffer)).getForm().getFields().filter((field) => field instanceof PDFTextField)
  expect(texts).toHaveLength(flatten ? 0 : 12)
  if (!flatten) {
    mkdirSync(outDir, { recursive: true })
    const at = path.join(outDir, 'app-fields.pdf')
    writeFileSync(at, buffer)
    checkSignedPdf(at)
  }
  await page.goto('/')
  await choose(page, name, buffer)
  await expect(pageOne(page)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'All ways - signed' })).toBeVisible()
  for (const number of pages) expectSame(await darkness(page, number), before[number - 1], number)
})

test('attached files are named, and stay only when that is chosen, and so is a new copy', async ({ page }) => {
  const doc = await PDFDocument.create()
  doc.addPage([612, 792])
  await doc.attach(new TextEncoder().encode('a,b'), 'prices.csv', { mimeType: 'text/csv' })
  await open(page, 'Offer', Buffer.from(await doc.save()))
  await drawSignature(page)
  await page.mouse.click(600, 300)
  await saved(page)
  const done = page.getByRole('dialog', { name: 'Your signed PDF is ready' })
  const attached = async (buffer: Buffer) => (await PDFDocument.load(buffer)).getAttachments().map(({ name }) => name)

  const without = await finish(page, async (dialog) => {
    await expect(dialog.getByRole('list', { name: 'Attached files' }).getByRole('listitem')).toHaveText(['prices.csv'])
    await expect(dialog.getByRole('checkbox', { name: 'Keep attached files' })).not.toBeChecked()
    await expect(dialog.getByRole('checkbox', { name: 'Flatten' })).toBeHidden() // there is no text
  })
  await expect(done).toContainText('The copy leaves out attached files.')
  expect(await attached(without.buffer)).toEqual([])
  await done.getByRole('button', { name: 'Done' }).click()

  const kept = await finish(page, (dialog) => dialog.getByRole('checkbox', { name: 'Keep attached files' }).check())
  await expect(done).toBeVisible()
  await expect(done).not.toContainText('leaves out')
  expect(await attached(kept.buffer)).toEqual(['prices.csv'])
})

test('text always goes on the page when the form is drawn anew, and too many files to list are not offered', async ({ page }) => {
  const doc = await PDFDocument.create()
  doc.addPage([612, 792])
  doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [], NeedAppearances: true }))
  for (let n = 0; n <= 100; n++) await doc.attach(new Uint8Array([n]), `${n}.txt`)
  await openSettings(page)
  await page.getByRole('checkbox', { name: 'Flatten when you finish' }).uncheck() // which this form overrules
  await expect(section(page, 'Defaults').getByRole('status')).toHaveText('Saved')
  await open(page, 'Form', Buffer.from(await doc.save()))
  await placeDate(page, 600, 500)
  await saved(page)
  const { buffer } = await finish(page, async (dialog) => {
    await expect(dialog).toContainText('This PDF has 101 files attached, too many to list here')
    await expect(dialog.getByRole('checkbox')).toHaveCount(1) // the seal
  })
  const copy = await PDFDocument.load(buffer)
  expect(copy.getAttachments()).toEqual([])
  expect(copy.getForm().getFields().filter((field) => field instanceof PDFTextField)).toEqual([])
})

test('Share hands the finished file to the device, where it can, and says when that fails', async ({ page }) => {
  await page.addInitScript(() => {
    const shared: { name: string; type: string; size: number }[] = []
    const answers = ['AbortError', 'NotAllowedError', '']
    Object.assign(window, { shared })
    Object.assign(navigator, {
      canShare: ({ files }: ShareData) => files?.[0]?.type === 'application/pdf',
      share: async ({ files }: ShareData) => {
        const [{ name, type, size }] = files!
        shared.push({ name, type, size })
        const answer = answers.shift()
        if (answer) throw new DOMException('', answer)
      },
    })
  })
  await open(page, 'Offer', await pdf(1))
  await drawSignature(page)
  await page.mouse.click(600, 300)
  await saved(page)
  const { buffer } = await finish(page)
  const done = page.getByRole('dialog', { name: 'Your signed PDF is ready' })
  const share = done.getByRole('button', { name: 'Share…' })
  const failed = done.getByText("Sharing didn't work.")
  const times = () => page.evaluate(() => (window as unknown as { shared: object[] }).shared)
  await share.click()
  await expect.poll(times).toEqual([{ name: 'Offer - signed.pdf', type: 'application/pdf', size: buffer.length }])
  await expect(failed).toBeHidden() // it was closed
  await share.click()
  await expect(failed).toBeVisible()
  await share.click()
  await expect(failed).toBeHidden()
})

test('without a way to share files there is no Share button', async ({ page }) => {
  await page.addInitScript(() => Object.assign(navigator, { canShare: undefined }))
  await open(page, 'Offer', await pdf(1))
  await drawSignature(page)
  await page.mouse.click(600, 300)
  await saved(page)
  await finish(page)
  const done = page.getByRole('dialog', { name: 'Your signed PDF is ready' })
  await expect(done.getByRole('button', { name: 'Download again' })).toBeVisible()
  await expect(done.getByRole('button', { name: 'Share…' })).toBeHidden()
})

test('Finish says what is there and what is not, and what the copy leaves out', async ({ page }) => {
  const doc = await PDFDocument.create()
  for (let n = 0; n < 5; n++) doc.addPage([612, 792])
  doc.addJavaScript('hello', 'app.alert(1)')
  await open(page, 'Contract', Buffer.from(await doc.save()))
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(finishDialog(page)).toContainText('Nothing is on this document yet.')
  await expect(finishDialog(page).getByRole('button', { name: 'Finish and download' })).toBeHidden()
  await finishDialog(page).getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('button', { name: 'Finish', exact: true })).toBeFocused()

  await drawSignature(page)
  await page.mouse.click(600, 300)
  await placeDate(page, 600, 500)
  await saved(page)
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(finishDialog(page)).toContainText('1 signature and 1 date on 1 page.')
  await expect(finishDialog(page)).toContainText('Nothing is on pages 2–5.')
  await expect(finishDialog(page)).toContainText('The copy leaves out scripts.')
  await expect(finishDialog(page)).toContainText('By finishing, you agree this is your legal electronic signature.')
  await finishDialog(page).getByRole('button', { name: 'Cancel' }).click()

  const { buffer } = await finish(page)
  const done = page.getByRole('dialog', { name: 'Your signed PDF is ready' })
  await expect(done).toContainText('OpenInk sent “Contract - signed.pdf” to your downloads.')
  await expect(done).toContainText('The copy leaves out scripts.')
  expect(buffer.toString('latin1')).not.toContain('app.alert')
  const again = page.waitForEvent('download')
  await done.getByRole('button', { name: 'Download again' }).click()
  expect((await again).suggestedFilename()).toBe('Contract - signed.pdf')
  await done.getByRole('button', { name: 'Done' }).click()
  await expect(done).toBeHidden()
  await expect(placed(page)).toBeVisible() // the document itself is as it was
})

test('the finished copy of a locked PDF opens without its password, and says so first', async ({ page }) => {
  const locked = readFileSync(fileURLToPath(new URL('../fixtures/encrypted/aes-128.pdf', import.meta.url)))
  await page.goto('/')
  await choose(page, 'Locked.pdf', locked)
  const asking = page.getByRole('dialog', { name: 'This PDF needs a password' })
  await asking.getByLabel('Password').fill('openink-user')
  await asking.getByLabel('Password').press('Enter')
  await expect(pageOne(page)).toBeVisible()
  const { x, y, width } = await boxOf(pageOne(page))
  await placeDate(page, x + width / 2, y + 100)
  await saved(page)
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(finishDialog(page)).toContainText("This document needs a password. The signed copy won't have one.")
  await finishDialog(page).getByRole('button', { name: 'Cancel' }).click()
  const { name, buffer } = await finish(page)
  await page.getByRole('button', { name: 'Done' }).click()
  expect((await finish(page)).buffer.equals(buffer)).toBe(true) // not a second signature, as long as this page is open
  await page.goto('/')
  // Signed, but nothing readable from it is kept: what there is to download is the locked original.
  await expect(card(page, 'Locked')).toContainText('Signed')
  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download original: Locked' }).click()
  expect(readFileSync(await (await downloading).path()).equals(locked)).toBe(true)
  await choose(page, name, buffer)
  await expect(pageOne(page)).toBeVisible()
})

const lineIn = async (buffer: Buffer) => {
  const { context } = await PDFDocument.load(buffer)
  const said = context.enumerateIndirectObjects().flatMap(([, object]) => {
    const bytes = object instanceof PDFRawStream ? decodePDFRawStream(object).decode() : new Uint8Array()
    return [...Buffer.from(bytes).toString('latin1').matchAll(/ActualText <([0-9A-F]+)>/gi)].map(([, hex]) => PDFHexString.of(hex).decodeText())
  })
  return said.find((text) => text.includes(' · ID '))
}
const certificates = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<unknown[]>((resolve) => {
        const opening = indexedDB.open('openink')
        opening.onsuccess = () => {
          const all = opening.result.transaction('certificate').objectStore('certificate').getAll()
          all.onsuccess = async () => {
            opening.result.close()
            const kept = all.result.map(async ({ name, fingerprint, signingKey, deviceKey }) => ({
              name,
              fingerprint,
              // Neither key can be read out, by this page or any script in it.
              readable: await Promise.all([signingKey, deviceKey].map((key) => crypto.subtle.exportKey(key === signingKey ? 'pkcs8' : 'raw', key).then(() => true, () => false))),
            }))
            resolve(await Promise.all(kept))
          }
        }
      }),
  )

test('the first Finish makes a certificate and seals the copy, and Recent says Signed until something changes', async ({ page }) => {
  await open(page, 'Lease', await pdf(1))
  await drawSignature(page)
  await page.mouse.click(600, 300)
  await saved(page)
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  const dialog = finishDialog(page)
  await expect(dialog.getByRole('checkbox', { name: 'Seal with a digital signature' })).toBeChecked()
  const submit = dialog.getByRole('button', { name: 'Finish and download' })
  await expect(submit).toHaveAttribute('aria-disabled', 'false')
  await dialog.getByLabel('Full name').fill('  ')
  await dialog.getByLabel('Email').fill('jane@')
  await submit.click()
  await expect(dialog).toContainText('Enter your name.')
  await expect(dialog).toContainText('Enter an email like name@example.com.')
  await expect(dialog.getByLabel('Full name')).toBeFocused()
  await dialog.getByLabel('Full name').fill('Jane Doe')
  await dialog.getByLabel('Email').fill('jane@example.com')
  await dialog.getByLabel('Signed at').fill('Mumbai, India')
  const downloading = page.waitForEvent('download')
  await dialog.getByLabel('Signed at').press('Enter')
  const first = readFileSync(await (await downloading).path())
  await page.getByRole('button', { name: 'Done' }).click()

  mkdirSync(outDir, { recursive: true })
  const at = path.join(outDir, 'app-sealed.pdf')
  writeFileSync(at, first)
  expect(checkSignedPdf(at).pdfsig).toContain('Jane Doe')
  const { context } = await PDFDocument.load(first)
  const signature = context.enumerateIndirectObjects().map(([, object]) => object).find((object) => object instanceof PDFDict && object.has(PDFName.of('ByteRange'))) as PDFDict
  expect((signature.get(PDFName.of('Location')) as PDFHexString).decodeText()).toBe('Mumbai, India')
  expect(await lineIn(first)).toMatch(/^Signed by Jane Doe · .+ · ID [0-9A-F]{4}-[0-9A-F]{4}$/)
  const [made] = (await certificates(page)) as { name: string }[]
  expect(made).toMatchObject({ name: 'Jane Doe', readable: [false, false] })

  // Nothing is asked again, and nothing changed: the same copy, not a second signature. Another place makes another one.
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await dialog.getByLabel('Signed at').fill('Mumbai, India')
  await expect(dialog.getByLabel('Email')).toBeHidden()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  const finishAt = async (place: string) => {
    await page.getByRole('button', { name: 'Finish', exact: true }).click()
    await expect(submit).toHaveAttribute('aria-disabled', 'false')
    await dialog.getByLabel('Signed at').fill(place)
    const downloading = page.waitForEvent('download')
    await submit.click()
    const buffer = readFileSync(await (await downloading).path())
    await page.getByRole('button', { name: 'Done' }).click()
    return buffer
  }
  expect((await finishAt('Mumbai, India')).equals(first)).toBe(true)
  const second = await finishAt('')
  expect(await lineIn(second)).not.toBe(await lineIn(first))
  expect(await certificates(page)).toEqual([made])

  await page.getByRole('link', { name: 'Home' }).click()
  await expect(card(page, 'Lease')).toContainText('Signed')
  const again = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download signed copy: Lease' }).click()
  const kept = await again
  expect(kept.suggestedFilename()).toBe('Lease - signed.pdf')
  expect(readFileSync(await kept.path()).equals(second)).toBe(true)

  // Changed in another tab: this one doesn't give out the old copy, and says what is there now.
  const other = await page.context().newPage()
  await other.goto('/')
  await card(other, 'Lease').getByRole('link').click()
  await expect(pageOne(other)).toBeVisible()
  await placeDate(other, 600, 500)
  await saved(other)
  await other.close()
  await page.getByRole('button', { name: 'Download signed copy: Lease' }).click()
  await expect(page.getByText('This document changed in another tab.')).toBeVisible()
  await expect(card(page, 'Lease')).toContainText('Draft')
  await expect(page.getByRole('button', { name: 'Download original: Lease' })).toBeVisible()
})

test('only what is on the screen is signed, not what another tab saved since', async ({ page, context }) => {
  // Both tabs can edit, as where the browser has no Web Locks.
  await context.addInitScript(() => {
    const request = LockManager.prototype.request as (...args: unknown[]) => Promise<unknown>
    LockManager.prototype.request = function (this: LockManager, name: string, ...rest: unknown[]) {
      return name.startsWith('openink-document-') ? (rest.at(-1) as (lock: object) => Promise<unknown>)({}) : request.call(this, name, ...rest)
    } as typeof LockManager.prototype.request
  })
  await open(page, 'Shared', await pdf(1))
  await placeDate(page, 600, 500)
  await saved(page)
  const other = await context.newPage()
  await other.goto(page.url())
  await expect(tool(other)).toBeEnabled()
  await placeDate(page, 600, 300) // which the other tab doesn't show
  await saved(page)

  let downloads = 0
  other.on('download', () => downloads++)
  await other.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(finishDialog(other)).toContainText('1 date on 1 page.')
  await finishDialog(other).getByRole('checkbox', { name: 'Seal with' }).uncheck()
  const submit = finishDialog(other).getByRole('button', { name: 'Finish and download' })
  await submit.click()
  await expect(finishDialog(other)).toContainText('This document changed in another tab. Go back to Home and open it again to see it as it is now, then finish.')
  expect(downloads).toBe(0)

  await finishDialog(other).getByRole('button', { name: 'Cancel' }).click()
  await other.getByRole('link', { name: 'Home' }).click()
  await other.getByRole('link', { name: 'Shared' }).click()
  await expect(tool(other)).toBeEnabled()
  await finish(other, async (dialog) => {
    await expect(dialog).toContainText('2 dates on 1 page.')
    await dialog.getByRole('checkbox', { name: 'Seal with' }).uncheck()
  })
})

test('a Finish that is called off makes no certificate', async ({ page }) => {
  await open(page, 'Off', await pdf(1))
  await placeDate(page, 600, 500)
  await saved(page)
  // Holds the certificate back until the dialog has closed.
  await page.evaluate(() => {
    const digest = SubtleCrypto.prototype.digest
    SubtleCrypto.prototype.digest = async function (...args) {
      const made = await digest.apply(this, args)
      await new Promise<void>((resolve) => Object.assign(window, { letGo: resolve }))
      return made
    }
  })
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await finishDialog(page).getByLabel('Full name').fill('Jnae Doe')
  await finishDialog(page).getByLabel('Email').fill('jane@example.com')
  await finishDialog(page).getByLabel('Signed at').press('Enter')
  await page.waitForFunction(() => 'letGo' in window)
  // What was chosen is what is being made, so it can't be changed meanwhile.
  await expect(finishDialog(page).getByRole('checkbox', { name: 'Seal with' })).toBeDisabled()
  await expect(finishDialog(page).getByLabel('Signed at')).toBeDisabled()
  await expect(finishDialog(page).getByRole('button', { name: 'Making your PDF…' })).toBeFocused()
  await finishDialog(page).getByRole('button', { name: 'Cancel' }).click()
  await page.evaluate(() => (window as unknown as { letGo(): void }).letGo())
  await page.waitForTimeout(500)
  expect(await certificates(page)).toEqual([])
})

test('a copy without the seal has no digital signature and makes no certificate', async ({ page }) => {
  await open(page, 'Plain', await pdf(1))
  await placeDate(page, 600, 500)
  await saved(page)
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await finishDialog(page).getByRole('checkbox', { name: 'Seal with a digital signature' }).click()
  await expect(finishDialog(page).getByLabel('Email')).toBeHidden()
  await finishDialog(page).getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await finishDialog(page).getByRole('checkbox', { name: 'Seal with a digital signature' }).click()
  const downloading = page.waitForEvent('download')
  await finishDialog(page).getByRole('button', { name: 'Finish and download' }).click()
  const buffer = readFileSync(await (await downloading).path())
  expect(buffer.toString('latin1')).not.toContain('/ByteRange')
  expect(await certificates(page)).toEqual([])
})

test('two tabs use one certificate, and a different name is pointed out', async ({ page, context }) => {
  await open(page, 'One', await pdf(1))
  await placeDate(page, 600, 500)
  await saved(page)
  const other = await context.newPage()
  await open(other, 'Two', await pdf(1))
  await placeDate(other, 600, 500)
  await saved(other)
  // Both ask who is signing. The first to finish makes the certificate; the other is told whose it is before it signs.
  await other.getByRole('button', { name: 'Finish', exact: true }).click()
  await finishDialog(other).getByLabel('Full name').fill('Bob Roe')
  await finishDialog(other).getByLabel('Email').fill('bob@example.com')
  await finish(page)
  const submit = finishDialog(other).getByRole('button', { name: 'Finish and download' })
  await submit.click()
  await expect(finishDialog(other)).toContainText('Another tab has just set up the seal for “Jane Doe” (jane@example.com).')
  await expect(finishDialog(other).getByLabel('Email')).toBeHidden()
  const downloading = other.waitForEvent('download')
  await submit.click()
  await downloading
  expect(await certificates(page)).toHaveLength(1)
  await other.close()

  await page.getByRole('button', { name: 'Done' }).click()
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const opening = indexedDB.open('openink')
        opening.onsuccess = () => {
          const tx = opening.result.transaction('profile', 'readwrite')
          tx.objectStore('profile').put({ name: 'Janet Roe' }, 'me')
          tx.oncomplete = () => (opening.result.close(), resolve())
        }
      }),
  )
  await page.reload()
  await expect(pageOne(page)).toBeVisible()
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(finishDialog(page)).toContainText('The seal will say “Jane Doe”, not “Janet Roe”.')
})

test("a PDF with a picture that can't be shown says so, and one whose pictures are fine doesn't", async ({ page }) => {
  const withPicture = async (broken: boolean, on = [1]) => {
    const doc = await PDFDocument.load(await pdf())
    const photo = await page.evaluate(async () => {
      const canvas = new OffscreenCanvas(300, 200)
      canvas.getContext('2d')!.fillRect(0, 0, 300, 200)
      return [...new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg' })).arrayBuffer())]
    })
    const image = await doc.embedJpg(new Uint8Array(photo))
    for (const index of on) doc.getPage(index).drawImage(image, { x: 72, y: 300 })
    await doc.flush()
    if (broken) {
      const { dict } = doc.context.lookup(image.ref) as PDFRawStream
      doc.context.assign(image.ref, PDFRawStream.of(dict, new Uint8Array(500).fill(7)))
    }
    return Buffer.from(await doc.save())
  }
  const notice = page.getByText("OpenInk can't show everything in this PDF.")

  await open(page, 'Fine', await withPicture(false))
  await expect(page.locator('canvas[data-page="2"][data-drawn="worker"]')).toBeAttached()
  await expect(page.locator('canvas[data-page="3"][data-drawn="worker"]')).toBeAttached()
  await expect(notice).toHaveCount(0)

  const broken = await withPicture(true)
  await page.goto('/')
  await choose(page, 'Broken.pdf', broken)
  await expect(notice).toContainText('Something is missing from page 2, and maybe from others.')
  await page.getByRole('button', { name: 'OK' }).click()
  await expect(notice).toHaveCount(0)
  await expect(region(page)).toBeFocused()

  // A letterhead, which pdf.js keeps with the document and not with a page.
  const letterhead = await withPicture(true, [0, 1, 2])
  await page.goto('/')
  await choose(page, 'Letterhead.pdf', letterhead)
  await expect(notice).toBeVisible()
})

test('Verify says who signed a PDF, and whether it changed since', async ({ page }) => {
  const [jane, omar] = [await makeSigner('Jane Doe', 'P-256', { issuer: 'Some Bank' }), await makeSigner('Omar \u202eevil')]
  const signed = await seal(update('', signedObjects(undefined, signatureDict('/Location (Pune)'))), jane)
  const again = await seal(update(signed, { 1: catalog('6 0 R 8 0 R'), 8: field('Signature2', 9), 9: signatureDict() }), omar)
  const buffer = (pdf: string) => Buffer.from(bytesOf(pdf))
  const cards = page.getByRole('article')

  await page.goto('/')
  await page.getByRole('link', { name: 'Verify a PDF' }).click()
  await expect(page).toHaveTitle('Verify a PDF · OpenInk')
  await choose(page, 'Lease.pdf', buffer(signed))
  await expect(page.getByRole('heading', { name: 'Lease.pdf' })).toBeFocused()
  await expect(cards).toHaveCount(1)
  await expect(cards.getByRole('heading', { name: 'Valid, unchanged' })).toBeVisible()
  for (const text of ['Jane Doe', 'Issued by Some Bank, not checked by OpenInk.', 'Pune', 'Claimed by the signer.', 'Not checked (offline)']) {
    await expect(cards.getByText(text).first()).toBeVisible()
  }

  expect(await give(page, 'drop', 'Signed twice.pdf', buffer(again))).toBe(false)
  await expect(page.getByRole('heading', { name: 'Signed twice.pdf' })).toBeVisible()
  await expect(cards.getByRole('heading')).toHaveText(['Changed after signing', 'Valid, unchanged'])
  await expect(cards.first()).toContainText("OpenInk doesn't check what else the later signers changed.")
  await expect(cards.last()).toContainText('Omar \ufffdevil')
  await expect(cards.last()).toContainText("Self-declared. OpenInk can't confirm who this is.")

  for (const [name, pdf, says] of [
    ['altered', signed.replace('Pay 100', 'Pay 900'), 'Changed after signing'],
    ['added to', update(signed, { 4: content('Pay 900') }), 'Changed after signing'],
    ['wrong key', await seal(update('', signedObjects()), { ...jane, privateKey: omar.privateKey }), 'Invalid signature'],
    ['broken', signed.replace('/Contents <308', '/Contents <318'), "Couldn't check"],
    ['junk', `${signed}startxref\n5\n%%EOF\n`, "Couldn't check"],
  ]) {
    await give(page, 'paste', name, buffer(pdf))
    await expect(page.getByRole('heading', { name })).toBeVisible()
    await expect(page.getByRole('heading', { level: 3 })).toHaveText([says])
  }
  await choose(page, 'locked.pdf', readFileSync('test/fixtures/encrypted/aes-256.pdf'))
  await expect(page.getByText('protected with a password')).toBeVisible()
  await choose(page, 'plain.pdf', await pdf())
  await expect(page.getByRole('heading', { level: 3, name: 'No digital signatures' })).toBeVisible()
  await choose(page, 'notes.pdf', Buffer.from('hello'))
  await expect(page.getByRole('alert')).toHaveText("That isn't a PDF.")
  await expect(page.getByRole('heading', { level: 3, name: 'No digital signatures' })).toHaveCount(0)
})

test('Verify says it could not check when the check stops or takes too long', async ({ page }) => {
  await page.clock.install()
  await page.goto('/#/verify')
  await expect(page.getByRole('heading', { name: 'Verify a PDF' })).toBeVisible()
  for (const [name, stops] of [['stops.pdf', true], ['hangs.pdf', false]] as const) {
    await page.evaluate((stops) => {
      window.Worker = class extends EventTarget {
        postMessage() {
          document.title = 'asked'
          if (stops) this.dispatchEvent(new Event('error'))
        }
        terminate() {}
      } as unknown as typeof Worker
    }, stops)
    await choose(page, name, await pdf())
    if (!stops) {
      await expect(page).toHaveTitle('asked')
      await expect(page.getByText('Checking…').first()).toBeVisible()
      await page.clock.fastForward(20_000)
    }
    await expect(page.getByRole('heading', { name })).toHaveText(`${name}: Couldn't check`)
    await expect(page.getByText("OpenInk couldn't finish checking this PDF.")).toBeVisible()
    await page.evaluate(() => (document.title = ''))
  }
})

// The pages: turning, moving, deleting and adding them.

const SHAPES = [[612, 792], [600, 300], [300, 300]]
/** Three pages, told apart by their shape and what they say. */
async function shapes() {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  for (const [index, size] of SHAPES.entries()) {
    doc.addPage(size as [number, number]).drawText(`Page ${index + 1}`, { x: 72, y: size[1] - 92, size: 24, font })
  }
  return Buffer.from(await doc.save())
}
const strip = (page: Page) => page.getByRole('navigation', { name: 'Pages' })
const pageTool = (page: Page, name: string) => page.getByRole('group', { name: 'Page', exact: true }).getByRole('button', { name })
/** How wide each page is for its height, by the strip once it is drawn, and by the page itself in the middle of the view. */
const ratios = (page: Page) =>
  strip(page)
    .locator('canvas')
    .evaluateAll((all) => (all as HTMLCanvasElement[]).map(({ width, height }) => (width === 3 ? 0 : Math.round((width / height) * 10) / 10)))
const ONE = 0.8
const TWO = 2
const THREE = 1
async function haveOrder(page: Page, ...order: number[]) {
  await expect.poll(() => ratios(page)).toEqual(order)
  await expect(page.getByText(`of ${order.length}`)).toBeVisible()
}
/** What each page of a file says, and how it is turned. */
async function pagesIn(buffer: Buffer) {
  const doc = await PDFDocument.load(buffer)
  return doc.getPages().map((page) => {
    // What was there before is drawn from a form of its own once something is placed on the page.
    const forms = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict)
    const contents = page.node.Contents()
    const refs = [...(contents && 'asArray' in contents ? contents.asArray() : [contents]), ...(forms?.values() ?? [])]
    const streams = refs.map((ref) => doc.context.lookup(ref))
    const said = streams.map((stream) => (stream instanceof PDFRawStream ? Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1') : '')).join('')
    const [text] = [...said.matchAll(/<([0-9A-F]+)> Tj/gi)].map(([, hex]) => PDFHexString.of(hex).decodeText())
    return [text, page.getRotation().angle]
  })
}

test('pages are turned, moved, added and deleted, and taken back, and the finished copy has them so', async ({ page }) => {
  await open(page, 'Pages', await shapes())
  await haveOrder(page, ONE, TWO, THREE)
  await drawSignature(page)
  await page.mouse.click(600, 300) // on page 1
  await expect(placed(page)).toBeVisible()

  // The buttons keep the focus, so a page can be moved on and on.
  await pageTool(page, 'Move page 1 later').click()
  await haveOrder(page, TWO, ONE, THREE)
  await expect(pageTool(page, 'Move page 2 later')).toBeFocused()
  await expect(page.getByText('Moved to page 2.')).toBeAttached()
  await page.keyboard.press('Enter')
  await haveOrder(page, TWO, THREE, ONE)
  await expect(placed(page, 3)).toBeVisible() // what is on a page goes along
  await expect(pageTool(page, 'Move page 3 later')).toHaveAttribute('aria-disabled', 'true')

  await pageTool(page, 'Turn page 3').click()
  await haveOrder(page, TWO, THREE, 1.3)
  await expect(placed(page, 3)).toBeVisible()
  await strip(page).getByRole('button', { name: 'Page 1', exact: true }).click()
  await pageTool(page, 'Add a blank page after page 1').click()
  await haveOrder(page, TWO, TWO, THREE, 1.3)
  await expect(page.getByText('Page 2 of 4')).toBeVisible()

  await strip(page).getByRole('button', { name: 'Page 3', exact: true }).click()
  await pageTool(page, 'Delete page 3').click()
  await haveOrder(page, TWO, TWO, 1.3)

  // Kept, with every step.
  await saved(page)
  await page.reload()
  await haveOrder(page, TWO, TWO, 1.3)
  await expect(placed(page, 3)).toBeAttached()
  const { buffer } = await finish(page)
  expect(await pagesIn(buffer)).toEqual([['Page 2', 0], [undefined, 0], ['Page 1', 90]])
  mkdirSync(outDir, { recursive: true })
  const at = path.join(outDir, 'app-pages.pdf')
  writeFileSync(at, buffer)
  checkSignedPdf(at)
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  for (const order of [[TWO, TWO, THREE, 1.3], [TWO, THREE, 1.3], [TWO, THREE, ONE], [TWO, ONE, THREE], [ONE, TWO, THREE]]) {
    await undo(page).click()
    await haveOrder(page, ...order)
  }
  await expect(placed(page)).toBeVisible()
  await named(page, 'Redo').click()
  await haveOrder(page, TWO, ONE, THREE)
})

test('deleting a page takes what is on it along, undo brings both back, and the last page stays', async ({ page }) => {
  await open(page, 'Delete', await shapes())
  await haveOrder(page, ONE, TWO, THREE)
  await drawSignature(page)
  await page.mouse.click(600, 300)
  await saved(page)
  await pageTool(page, 'Delete page 1').click()
  await haveOrder(page, TWO, THREE)
  await expect(page.getByRole('button', { name: /^Signature, page/ })).toHaveCount(0)
  expect(await storedItems(page)).toHaveLength(0)
  await undo(page).click()
  await haveOrder(page, ONE, TWO, THREE)
  await expect(placed(page)).toBeVisible()
  await named(page, 'Redo').click()
  await haveOrder(page, TWO, THREE)
  await pageTool(page, 'Delete page 1').click()
  await haveOrder(page, THREE)
  await expect(pageTool(page, 'Delete page 1')).toHaveAttribute('aria-disabled', 'true')
  await pageTool(page, 'Delete page 1').click({ force: true })
  await haveOrder(page, THREE)
})

test('a page is dragged to another place in the strip, and a mouse has the tools of the page under it', async ({ page }) => {
  await open(page, 'Drag', await shapes())
  await haveOrder(page, ONE, TWO, THREE)
  const [first, , third] = await Promise.all([0, 1, 2].map((at) => middle(strip(page).locator('canvas').nth(at))))
  await dragAlong(page, first, third)
  await haveOrder(page, TWO, THREE, ONE)
  await dragAlong(page, third, [third[0], 200]) // let go away from the strip: nothing
  await haveOrder(page, TWO, THREE, ONE)

  // The drag library stops every click for 50 ms after a drop, which only a test is quick enough to meet.
  await page.evaluate(() => new Promise((done) => setTimeout(done, 60)))
  await page.mouse.move(first[0], first[1])
  await strip(page).getByTitle('Delete page 1').click()
  await haveOrder(page, THREE, ONE)
})

test('the tools stay with the page they were used on, also where the pages cannot be scrolled', async ({ page }) => {
  const doc = await PDFDocument.create()
  for (const width of [300, 200, 100]) doc.addPage([width, 100])
  await open(page, 'Small', Buffer.from(await doc.save()))
  await haveOrder(page, 3, 2, 1)
  await strip(page).getByRole('button', { name: 'Page 3', exact: true }).click()
  await expect(page.getByText('Page 3 of 3')).toBeVisible()
  await pageTool(page, 'Move page 3 earlier').click()
  await haveOrder(page, 3, 1, 2)
  await pageTool(page, 'Move page 2 earlier').click()
  await haveOrder(page, 1, 3, 2)
  await pageTool(page, 'Delete page 1').click()
  await haveOrder(page, 3, 2)
})

test('a change of the pages that could not be saved is saved on trying again', async ({ page }) => {
  await canFillUp(page)
  await open(page, 'Full', await shapes())
  await page.evaluate(() => Object.assign(window, { full: true }))
  await pageTool(page, 'Delete page 1').click()
  await expect(page.getByText('This device is out of space.')).toBeVisible()
  await haveOrder(page, TWO, THREE)
  await page.evaluate(() => Reflect.deleteProperty(window, 'full'))
  await page.getByRole('button', { name: 'Try again' }).click()
  await saved(page)
  await page.reload()
  await haveOrder(page, TWO, THREE)
})

test('a document whose stored pages are not the ones on the screen is not finished', async ({ page }) => {
  await open(page, 'Other pages', await pdf(1))
  await placeDate(page, 600, 300)
  await saved(page)
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const opening = indexedDB.open('openink')
        opening.onsuccess = () => {
          const documents = opening.result.transaction('documents', 'readwrite').objectStore('documents')
          const all = documents.getAll()
          all.onsuccess = () => {
            const [record] = all.result
            record.pages[0].rotation = 90
            documents.put(record).onsuccess = () => {
              opening.result.close()
              resolve()
            }
          }
        }
      }),
  )
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await finishDialog(page).getByRole('checkbox', { name: 'Seal with' }).uncheck()
  await finishDialog(page).getByRole('button', { name: 'Finish and download' }).click()
  await expect(finishDialog(page)).toContainText('This document changed in another tab.')
})

test('pages that cannot be taken apart stay as they were, and are said to', async ({ page }) => {
  const doc = await PDFDocument.load(await shapes())
  const { context } = doc
  const broken = context.register(PDFRawStream.of(context.obj({ Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9], Filter: 'FlateDecode' }) as PDFDict, new Uint8Array([1, 2, 3, 4])))
  const drawn = context.register(context.stream('/Broken Do'))
  doc.getPages()[1].node.set(PDFName.of('Resources'), context.obj({ XObject: { Broken: broken } }))
  doc.getPages()[1].node.set(PDFName.of('Contents'), drawn)
  await open(page, 'Broken', Buffer.from(await doc.save()))
  await pageTool(page, 'Delete page 1').click()
  await expect(page.getByText("OpenInk can't change the pages of this PDF that way, so it left them as they were.")).toBeVisible()
  await expect(page.getByText('Page 1 of 3')).toBeVisible()
  await expect(undo(page)).toHaveAttribute('aria-disabled', 'true')
  await expect(tool(page)).toBeEnabled()
})

test('a second tab goes on from the pages as the first one left them', async ({ page, context }) => {
  await open(page, 'Two tabs', await shapes())
  const other = await context.newPage()
  await other.goto(page.url())
  await expect(other.getByText('This document is open in another tab.')).toBeVisible()
  await expect(other.getByRole('group', { name: 'Page', exact: true })).toHaveCount(0)
  await pageTool(page, 'Delete page 1').click()
  await haveOrder(page, TWO, THREE)
  await saved(page)
  await page.close()
  await expect(tool(other)).toBeEnabled()
  await haveOrder(other, TWO, THREE)
  await pageTool(other, 'Turn page 1').click()
  await haveOrder(other, 0.5, THREE)
})

test('leaving in the middle of a change of the pages loses nothing', async ({ page }) => {
  await open(page, 'Leave', await shapes())
  await pageTool(page, 'Move page 1 later').click()
  await page.getByRole('link', { name: 'Home' }).click()
  await card(page, 'Leave').getByRole('link').click()
  await haveOrder(page, TWO, ONE, THREE)
})

// Adding another PDF.

/** The `shapes` of another file: wide pages that say "Added 1" and so on. */
async function wide(count = 2, build?: (doc: PDFDocument) => void | Promise<void>) {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  for (let n = 1; n <= count; n++) doc.addPage([600, 200]).drawText(`Added ${n}`, { x: 72, y: 100, size: 24, font })
  await build?.(doc)
  return Buffer.from(await doc.save())
}
const ADDED = 3
async function addPdf(page: Page, name: string, buffer: Buffer) {
  const pages = page.getByRole('button', { name: 'Pages', exact: true })
  if ((await pages.getAttribute('aria-expanded')) === 'false') await pages.click() // as it is for a single page
  const choosing = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Add PDF' }).click()
  await (await choosing).setFiles(file(name, buffer))
}
const storedFiles = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<string[]>((resolve) => {
        const opening = indexedDB.open('openink')
        opening.onsuccess = () => {
          const all = opening.result.transaction('sources').objectStore('sources').getAll()
          all.onsuccess = () => {
            opening.result.close()
            resolve(all.result.map(({ name }) => name).toSorted())
          }
        }
      }),
  )

test('another PDF is added after a page or at the end, and the signed copy has both', async ({ page }) => {
  const first = await shapes()
  await open(page, 'First', first)
  await haveOrder(page, ONE, TWO, THREE)
  await addPdf(page, 'Second.pdf', await wide())
  const asked = page.getByRole('dialog', { name: 'Add Second.pdf' })
  await expect(asked).toContainText('It has 2 pages.')
  await asked.getByRole('button', { name: 'After page 1' }).click()
  await haveOrder(page, ONE, ADDED, ADDED, TWO, THREE)
  await expect(page.getByText('2 pages added after page 1.')).toBeAttached()
  await expect(page.getByText('Page 2 of 5')).toBeVisible() // where they are
  await expect(page.getByRole('button', { name: 'Add PDF' })).toBeFocused()

  await undo(page).click()
  await haveOrder(page, ONE, TWO, THREE)
  await named(page, 'Redo').click()
  await haveOrder(page, ONE, ADDED, ADDED, TWO, THREE)
  await pageTool(page, 'Delete page').click()
  await haveOrder(page, ONE, ADDED, TWO, THREE)
  await saved(page)
  await page.reload()
  await haveOrder(page, ONE, ADDED, TWO, THREE)

  // On the last page there is nothing to ask.
  await strip(page).getByRole('button', { name: 'Page 4', exact: true }).click()
  await expect(page.getByText('Page 4 of 4')).toBeVisible()
  // Its id comes before the first file's, and so it does in the store.
  await page.evaluate(() => {
    const make = crypto.randomUUID.bind(crypto)
    crypto.randomUUID = () => make().replace(/^.{8}/, '00000000') as ReturnType<typeof make>
  })
  await addPdf(page, 'Third.pdf', await wide(1))
  await haveOrder(page, ONE, ADDED, TWO, THREE, ADDED)
  await saved(page)
  expect(await storedFiles(page)).toEqual(['First.pdf', 'Second.pdf', 'Third.pdf'])

  // Unsigned, what there is to download is the file it began with, wherever the others are in the store.
  await page.getByRole('link', { name: 'Home' }).click()
  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download original: First' }).click()
  expect(readFileSync(await (await downloading).path()).equals(first)).toBe(true)
  await card(page, 'First').getByRole('link').click()
  await haveOrder(page, ONE, ADDED, TWO, THREE, ADDED)

  await placeDate(page, 600, 300)
  await saved(page)
  const { buffer } = await finish(page)
  expect((await pagesIn(buffer)).map(([says]) => says)).toEqual(['Page 1', expect.stringMatching(/^Added/), 'Page 2', 'Page 3', 'Added 1'])
  mkdirSync(outDir, { recursive: true })
  const at = path.join(outDir, 'app-joined.pdf')
  writeFileSync(at, buffer)
  checkSignedPdf(at)
})

test('says what will not come along with an added PDF, which can still be called off', async ({ page }) => {
  await open(page, 'First', await pdf(1))
  const formed = await wide(1, async (doc) => {
    const field = doc.getForm().createTextField('Name')
    field.setText('Jane Doe')
    field.addToPage(doc.getPages()[0], { x: 300, y: 90, width: 200, height: 30 })
    await doc.attach(Buffer.from('hello'), 'notes.txt')
  })
  await addPdf(page, 'Form.pdf', formed)
  const asked = page.getByRole('dialog', { name: 'Add Form.pdf' })
  await expect(asked).toContainText('The files attached to it are left out. What\'s filled in on its form becomes part of the page.')
  await asked.getByRole('button', { name: 'Cancel' }).click()
  await expect(asked).toBeHidden()
  await expect(page.getByText('Page 1 of 1')).toBeVisible()
  expect(await storedFiles(page)).toEqual(['First.pdf'])
})

test('an added PDF that cannot be read, or is too much, is refused in words', async ({ page }) => {
  await open(page, 'First', await pdf(2))
  const refused = page.getByRole('dialog', { name: "That PDF wasn't added" })
  for (const [name, buffer, why] of [
    ['Not.pdf', Buffer.from('nothing like a PDF'), /isn't a PDF/],
    ['Many.pdf', await pdf(999), 'more than 1,000 pages'],
  ] as const) {
    await addPdf(page, name, buffer)
    await expect(refused).toContainText(why, { timeout: 30_000 })
    await refused.getByRole('button', { name: 'Close' }).click()
    await expect(refused).toBeHidden()
  }
  // Stands in for a document that is just under the most it can hold. Only what its pages need counts.
  // The first file by id is the document's own, so the unused one has an id that no random one comes after.
  const fill = (unused: boolean) => page.evaluate(
    (unused) =>
      new Promise<void>((resolve) => {
        const opening = indexedDB.open('openink')
        opening.onsuccess = () => {
          const files = opening.result.transaction('sources', 'readwrite').objectStore('sources')
          const all = files.getAll()
          all.onsuccess = () => {
            const big = { ...all.result.find(({ id }) => id !== 'unused'), bytes: { bytes: new Uint8Array(100 * 1024 * 1024 - 500), type: 'application/pdf' } }
            files.put(unused ? { ...big, id: 'unused' } : big).onsuccess = () => {
              opening.result.close()
              resolve()
            }
          }
        }
      }),
    unused,
  )
  await fill(true)
  await addPdf(page, 'Big.pdf', await pdf(3))
  const asked = page.getByRole('dialog', { name: 'Add Big.pdf' })
  await asked.getByRole('button', { name: 'Cancel' }).click()
  await expect(asked).toBeHidden()
  await fill(false)
  await addPdf(page, 'Big.pdf', await pdf(3))
  await expect(refused).toContainText('Together these PDFs are over 100 MB')
  await refused.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByText('Page 1 of 2')).toBeVisible()
  await expect(undo(page)).toHaveAttribute('aria-disabled', 'true')
})

test('a locked PDF that was added asks for its password by name, and its pages are never kept readable', async ({ page }) => {
  const locked = readFileSync(fileURLToPath(new URL('../fixtures/encrypted/aes-128.pdf', import.meta.url)))
  await open(page, 'First', await pdf(1))
  await addPdf(page, 'Locked.pdf', locked)
  const first = page.getByRole('dialog', { name: 'Locked.pdf needs a password' })
  await first.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByText('of 1', { exact: false }).first()).toBeVisible()
  expect(await storedFiles(page)).toEqual(['First.pdf'])

  await addPdf(page, 'Locked.pdf', locked)
  await first.getByLabel('Password').fill('openink-user')
  await first.getByLabel('Password').press('Enter')
  await expect(page.getByText(/added after page 1\./)).toBeAttached()
  await expect(first).toBeHidden()
  await saved(page)
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await finishDialog(page).getByRole('button', { name: /Close|Cancel/ }).click()

  await page.reload()
  const again = page.getByRole('dialog', { name: 'Locked.pdf needs a password' })
  await again.getByLabel('Password').fill('not it')
  await again.getByLabel('Password').press('Enter')
  await expect(again).toContainText("That password didn't work.")
  await again.getByLabel('Password').fill('openink-user')
  await again.getByLabel('Password').press('Enter')
  await expect(pageOne(page)).toBeVisible()

  // With its pages gone the document opens without it, and taking them back asks.
  while (!(await page.getByText('Page 1 of 1').isVisible())) {
    await strip(page).getByRole('button', { name: 'Page 2', exact: true }).click()
    await pageTool(page, 'Delete page 2').click()
    await expect(tool(page)).toBeEnabled()
    await saved(page)
  }
  await page.reload()
  await expect(pageOne(page)).toBeVisible()
  await undo(page).click()
  await again.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByText('Those pages are from a PDF that needs its password')).toBeVisible()
  await expect(page.getByText('Page 1 of 1')).toBeVisible()
})

test('a PDF that could not be saved with its pages is saved on trying again', async ({ page }) => {
  await canFillUp(page)
  await open(page, 'Full', await pdf(1))
  await page.evaluate(() => Object.assign(window, { full: true }))
  await addPdf(page, 'Second.pdf', await wide())
  await expect(page.getByText('This device is out of space.')).toBeVisible()
  await expect(page.getByText('of 3')).toBeVisible()
  await isRefused(page, () => undo(page).click()) // its pages can still be shown, though it isn't stored
  await expect(page.getByText('of 1')).toBeVisible()
  await isRefused(page, () => named(page, 'Redo').click())
  await expect(page.getByText('of 3')).toBeVisible()
  await page.evaluate(() => Reflect.deleteProperty(window, 'full'))
  await page.getByRole('button', { name: 'Try again' }).click()
  await saved(page)
  await page.reload()
  await expect(page.getByText('of 3')).toBeVisible()
  expect(await storedFiles(page)).toEqual(['Full.pdf', 'Second.pdf'])
})

const certificateFile = (name: string) => fileURLToPath(new URL(`../fixtures/certificates/${name}.p12`, import.meta.url))
const FILE_PASSWORD = 'påss word 1' // of every one of those files
const PASSPHRASE = 'correct horse'
const section = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
async function openSettings(page: Page) {
  await page.goto('/#/settings')
  await expect(section(page, 'Profile')).toBeVisible()
}
/** Imports a certificate in Settings, which is open. */
async function importOne(page: Page, name = 'chain') {
  await section(page, 'Certificate').getByRole('button', { name: 'Import a certificate' }).click()
  const dialog = page.getByRole('dialog', { name: 'Import a certificate' })
  await dialog.getByLabel('Certificate file').setInputFiles(certificateFile(name))
  await dialog.getByLabel('File password').fill(FILE_PASSWORD)
  await dialog.getByLabel('New passphrase').fill(PASSPHRASE)
  await dialog.getByRole('button', { name: 'Import', exact: true }).click()
  return dialog
}

test('Settings keeps who you are as each field is left, and it is filled in on a page', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('link', { name: 'Settings' }).click()
  await expect(page).toHaveTitle('Settings · OpenInk')
  const profile = section(page, 'Profile')
  await profile.getByLabel('Full name').fill('  Jane Doe ')
  await expect(profile.getByLabel('Initials')).toHaveAttribute('placeholder', 'JD')
  await profile.getByLabel('Full name').press('Tab')
  await expect(profile.getByRole('status')).toHaveText('Saved')
  await profile.getByLabel('Initials').fill('JQD')
  await profile.getByLabel('Company').fill('Acme Studio')
  await profile.getByLabel('Company').press('Enter')
  await expect(profile.getByRole('status')).toHaveText('Saved')
  await profile.getByLabel('Job title').fill('Owner')
  await page.goBack() // with that field still in use
  await page.getByRole('link', { name: 'Settings' }).click()
  await expect(profile.getByLabel('Job title')).toHaveValue('Owner')
  await page.reload()
  await expect(profile.getByLabel('Full name')).toHaveValue('Jane Doe')
  await expect(profile.getByLabel('Initials')).toHaveValue('JQD')

  await open(page, 'Lease', await pdf(1))
  await chooseTool(page, 'Company')
  await expect(page.getByText('Click where your company goes')).toBeVisible()
  await page.mouse.click(600, 300)
  await expect(page.getByRole('button', { name: /^Company, page 1: Acme Studio/ })).toBeVisible()
  // Typed initials start as the person's own, not the first letters of the name.
  await chooseTool(page, 'Initials')
  const dialog = page.getByRole('dialog', { name: 'Add your initials' })
  await dialog.getByRole('tab', { name: 'Type' }).click()
  await expect(dialog.getByRole('textbox')).toHaveValue('JQD')
})

test('signatures are made, chosen and deleted in Settings, up to five', async ({ page }) => {
  await openSettings(page)
  const mine = section(page, 'My signatures')
  const make = mine.getByRole('button', { name: 'New signature' })
  const dialog = page.getByRole('dialog', { name: 'Add your signature' })
  for (const [index, name] of ['One', 'Two', 'Three', 'Four', 'Five'].entries()) {
    await make.click()
    await dialog.getByRole('tab', { name: 'Type' }).click()
    await dialog.getByRole('textbox').fill(name)
    await expect(dialog.getByRole('checkbox')).toHaveCount(0) // it is only made to be kept
    await dialog.getByRole('button', { name: 'Save signature' }).click()
    await expect(mine.getByRole('listitem')).toHaveCount(index + 1)
    await expect(dialog).toBeHidden()
    if (index < 4) await expect(make).toBeFocused()
  }
  await expect(make).toHaveCount(0)
  await expect(mine).toContainText('5 is the most OpenInk keeps.')
  await expect(page.getByRole('heading', { name: 'My signatures' })).toBeFocused()

  await mine.getByRole('button', { name: /^Make signature 3 the default/ }).click()
  await expect(mine.getByText('Default', { exact: true })).toHaveCount(1)
  await mine.getByRole('button', { name: 'Delete signature 1' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
  await expect(mine.getByRole('listitem')).toHaveCount(4)
  await expect(make).toBeVisible()

  await open(page, 'Lease', await pdf(1))
  await chooseTool(page, 'Signature')
  await expect(page.getByText('Click where your signature goes')).toBeVisible() // the default, with nothing asked
  await page.mouse.click(600, 300)
  await expect.poll(async () => (await storedItems(page)).length).toBe(1)
})

test('defaults are what new things start with, and what is there stays', async ({ page }) => {
  await page.clock.setFixedTime(new Date(2026, 8, 7, 12))
  await open(page, 'Lease', await pdf(1))
  await placeDate(page, 600, 500)
  await saved(page)
  await openSettings(page)
  const defaults = section(page, 'Defaults')
  await defaults.getByLabel('Date format').selectOption({ label: '2026-09-07' })
  await expect(defaults.getByRole('status')).toHaveText('Saved')
  await defaults.getByTitle('Blue').click()
  for (const name of ['Name, date and ID under signatures', 'Line things up as you drag', 'Flatten when you finish']) {
    await defaults.getByRole('checkbox', { name }).uncheck()
    await expect(defaults.getByRole('status')).toHaveText('Saved')
  }
  await page.reload()
  await expect(defaults.getByTitle('Blue').getByRole('radio')).toBeChecked()
  await expect(defaults.getByRole('checkbox', { name: 'Line things up as you drag' })).not.toBeChecked()

  await page.goto('/')
  await card(page, 'Lease').getByRole('link').click()
  await expect(pageOne(page)).toBeVisible()
  await placeDate(page, 600, 300)
  await expect(page.getByRole('button', { name: /^Date, page 1: 2026-09-07/ })).toBeVisible()
  await tool(page).click()
  await answerName(page, 'Jane Doe')
  await expect(pad(page).getByTitle('Blue').getByRole('radio')).toBeChecked()
  await draw(page)
  await pad(page).getByRole('button', { name: 'Use signature' }).click()
  await expect(pad(page)).toBeHidden()
  await page.mouse.click(600, 420)
  await expect.poll(async () => (await storedItems(page)).length).toBe(3)
  const [first, second, signature] = (await storedItems(page)) as unknown as { props: Record<string, unknown> }[]
  expect(first.props).toMatchObject({ format: 'd MMM yyyy', ink: '#16181d' })
  expect(second.props).toMatchObject({ format: 'yyyy-MM-dd', ink: '#1f3d99' })
  expect(signature.props).toMatchObject({ idLine: false })

  // Dragged to 3 pixels from the margin, where it would otherwise snap.
  const date = page.getByRole('button', { name: /^Date, page 1: 2026-09-07/ })
  const [x, y] = await middle(date)
  const shown = await boxOf(pageOne(page))
  const { width } = await boxOf(date)
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(shown.x + 96 + 3 + width / 2 - 4, y, { steps: 6 })
  await expect.poll(async () => (await middle(date))[0]).not.toBeCloseTo(x, 0)
  await expect(page.locator('[data-guide]')).toHaveCount(0)
  await page.mouse.up()

  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(finishDialog(page).getByRole('checkbox', { name: 'Flatten' })).not.toBeChecked()
})

test('a certificate from a file seals the copy, and asks for its passphrase once in each page', async ({ page }) => {
  await openSettings(page)
  const mine = section(page, 'Certificate')
  await mine.getByRole('button', { name: 'Import a certificate' }).click()
  const dialog = page.getByRole('dialog', { name: 'Import a certificate' })
  const submit = dialog.getByRole('button', { name: 'Import', exact: true })
  await submit.click()
  await expect(dialog).toContainText('Choose a file.')
  await expect(dialog).toContainText('Use at least 8 characters.')
  await expect(dialog.getByLabel('Certificate file')).toBeFocused()
  await dialog.getByLabel('Certificate file').setInputFiles(certificateFile('expired'))
  await dialog.getByLabel('File password').fill('not it')
  await dialog.getByLabel('New passphrase').fill(PASSPHRASE)
  await submit.click()
  await expect(dialog).toContainText('Wrong password.')
  await expect(dialog.getByLabel('File password')).toBeFocused()
  await dialog.getByLabel('File password').fill(FILE_PASSWORD)
  await submit.click()
  await expect(dialog).toContainText('This certificate ended on')
  await dialog.getByLabel('Certificate file').setInputFiles(certificateFile('chain'))
  await submit.click()
  await expect(dialog).toBeHidden()
  await expect(mine).toContainText('Example Middle')
  await expect(mine.getByRole('button', { name: 'Import a certificate' })).toBeFocused()

  // Its key is open in this page still, so nothing is asked.
  await page.getByRole('link', { name: 'Home' }).click()
  await choose(page, 'Lease.pdf', await pdf(1))
  await expect(pageOne(page)).toBeVisible()
  await placeDate(page, 600, 300)
  await saved(page)
  const passphrase = finishDialog(page).getByLabel('Certificate passphrase')
  const { buffer } = await finish(page, () => expect(passphrase).toBeHidden())
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  mkdirSync(outDir, { recursive: true })
  const at = path.join(outDir, 'app-imported.pdf')
  writeFileSync(at, buffer)
  expect(checkSignedPdf(at).pdfsig).toContain('Jané Doe')

  await page.reload()
  await expect(pageOne(page)).toBeVisible()
  await placeDate(page, 600, 420)
  await saved(page)
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await passphrase.fill('wrong horse')
  const seal = finishDialog(page).getByRole('button', { name: 'Finish and download' })
  await seal.click()
  await expect(finishDialog(page)).toContainText('Wrong passphrase.')
  await expect(passphrase).toBeFocused()
  await passphrase.fill(PASSPHRASE)
  let downloading = page.waitForEvent('download')
  await passphrase.press('Enter')
  await downloading
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await placeDate(page, 600, 200)
  await saved(page)
  await finish(page, () => expect(passphrase).toBeHidden())
  await page.getByRole('button', { name: 'Done', exact: true }).click()

  // Once it has ended it seals nothing, and the copy can still be made.
  await page.clock.setFixedTime(new Date(2101, 0, 1))
  await page.reload()
  await expect(pageOne(page)).toBeVisible()
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(finishDialog(page)).toContainText('ended')
  await expect(finishDialog(page).getByRole('checkbox', { name: 'Seal with a digital signature' })).toHaveCount(0)
  await expect(passphrase).toHaveCount(0)
  downloading = page.waitForEvent('download')
  await seal.click()
  expect(readFileSync(await (await downloading).path()).includes('/ByteRange')).toBe(false)
  await openSettings(page)
  await expect(mine).toContainText("It can't seal new PDFs.")
})

test('a new certificate takes the place of the old one, unless another tab was first', async ({ page, context }) => {
  await openSettings(page)
  const other = await context.newPage()
  await openSettings(other)
  const make = async (page: Page, button: string, name: string) => {
    await section(page, 'Certificate').getByRole('button', { name: button }).click()
    const dialog = page.getByRole('dialog', { name: /^Make a/ })
    await dialog.getByLabel('Full name').fill(name)
    await dialog.getByLabel('Email').fill('jane@example.com')
    await dialog.getByRole('button', { name: 'Make certificate' }).click()
    return dialog
  }
  await expect(await make(page, 'Make one now', 'Jane Doe')).toBeHidden()
  await expect(section(page, 'Certificate')).toContainText('You, on this device')
  // The other tab still shows none. It doesn't take the place of one it never showed.
  const dialog = await make(other, 'Make one now', 'Bob Roe')
  await expect(dialog.getByRole('alert')).toContainText('Your certificate changed in another tab.')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(section(other, 'Certificate')).toContainText('Jane Doe')
  await expect(await make(other, 'Make a new one', 'Bob Roe')).toBeHidden()
  await expect(section(other, 'Certificate')).toContainText('Bob Roe')
  expect(await certificates(page)).toMatchObject([{ name: 'Bob Roe', readable: [false, false] }])
})

test('Delete everything leaves nothing, in this tab or another', async ({ page, context }) => {
  await open(page, 'Lease', await pdf(1))
  await placeDate(page, 600, 300)
  await saved(page)
  await finish(page)
  const other = await context.newPage()
  await other.goto('/')
  await card(other, 'Lease').getByRole('link').click()
  await expect(pageOne(other)).toBeVisible()
  await openSettings(page) // so the other tab may change it
  await other.evaluate(() => {
    IDBObjectStore.prototype.put = () => {
      throw new DOMException('Full', 'QuotaExceededError')
    }
  })
  await placeDate(other, 600, 500) // a change that isn't saved, so it would ask before it goes
  const checking = await context.newPage() // never opens the storage, and shows what is in a file
  await checking.goto('/#/verify')
  await checking.evaluate(() => ((window as { before?: true }).before = true))
  await expect(other.getByRole('banner')).not.toContainText('Saved')
  other.on('dialog', (dialog) => void dialog.dismiss()) // stays, if it is asked

  const data = section(page, 'Data')
  await expect(data).toContainText('1 document is kept on this device.')
  await data.getByRole('button', { name: 'Delete everything' }).click()
  const sure = page.getByRole('alertdialog')
  await expect(sure).toContainText('and your certificate')
  await sure.getByRole('button', { name: 'Cancel' }).click()
  await expect(data).toContainText('1 document is kept')
  await data.getByRole('button', { name: 'Delete everything' }).click()
  await sure.getByRole('button', { name: 'Delete everything' }).click()

  await expect(page.getByText('Choose a file', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Lease' })).toHaveCount(0)
  await expect(pageOne(other)).toHaveCount(0) // it went from the screen of the other tab too
  await expect.poll(() => checking.evaluate(() => 'before' in window)).toBe(false)
  await openSettings(page)
  await expect(section(page, 'Profile').getByLabel('Full name')).toHaveValue('')
  await expect(section(page, 'Certificate').getByRole('button', { name: 'Make one now' })).toBeVisible()
  await expect(data).toContainText('No documents are kept')
  // Both tabs work again.
  await open(other, 'Next', await pdf(1))
})

test('the promise on Home leads to About', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('link', { name: 'Your files stay on this device unless you send them.' }).click()
  await expect(page.getByRole('heading', { name: 'About' })).toBeFocused()
  await expect(section(page, 'About')).toBeInViewport()
  await expect(section(page, 'About')).toContainText(/Version \d+\.\d+\.\d+/)
})

test('Home says what OpenInk is and leads to the privacy page', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByText('OpenInk is a free, open source app to edit and sign PDFs, and to ask others to sign them.')).toBeVisible()
  await page.getByRole('link', { name: 'Privacy', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Privacy', exact: true })).toBeVisible()
})

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false })

  test('the page still says what OpenInk is and leads to the privacy page', async ({ page }) => {
    await page.goto('/')
    const about = page.getByRole('paragraph').first() // getByText skips what is in a noscript
    await expect(about).toBeVisible()
    await expect(about).toHaveText(/^OpenInk is a free, open source app to edit and sign PDFs, and to ask others to sign them\./)
    await page.getByRole('link', { name: 'Privacy', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Privacy', exact: true })).toBeVisible()
  })
})

// Filling in the PDF's own form.

const form = (page: Page) => page.getByRole('group', { name: 'Form', exact: true })
const fieldOn = (page: Page, label: string) => form(page).getByLabel(label, { exact: true })
/** What each field on the pages that are drawn holds, in order. */
const heldIn = (page: Page) =>
  form(page)
    .locator('[data-field]')
    .evaluateAll((all) => (all as HTMLInputElement[]).map((one) => (one.type === 'checkbox' || one.type === 'radio' ? one.checked : one.value)))

/** What can still be filled in on a finished copy, which has a field for its signature as well. */
const fieldsIn = async (buffer: Buffer) => {
  const fields = (await PDFDocument.load(buffer)).getForm().getFields()
  return fields.map((field) => field.getName()).filter((name) => name !== 'Signature1')
}

/** Four pages. The form is on the first, but for its last field, which is on the last. */
async function tenancy(more: (doc: PDFDocument) => void = () => {}) {
  const doc = await PDFDocument.create()
  const [first, , , last] = [1, 2, 3, 4].map(() => doc.addPage([612, 792]))
  const made = doc.getForm()
  const at = (x: number, y: number, width: number, height: number) => ({ x, y, width, height, borderWidth: 1, borderColor: rgb(0.4, 0.4, 0.4) })
  made.createTextField('Full name').addToPage(first, at(60, 700, 240, 22))
  const birth = made.createTextField('Date of birth')
  birth.setMaxLength(8)
  birth.enableCombing()
  birth.addToPage(first, at(330, 700, 160, 22))
  const notes = made.createTextField('Notes')
  notes.enableMultiline()
  notes.addToPage(first, at(60, 600, 430, 70))
  const state = made.createDropdown('State')
  state.addOptions(['California', 'New York', 'Texas'])
  state.addToPage(first, at(60, 550, 160, 22))
  made.createCheckBox('I have a pet').addToPage(first, at(60, 510, 14, 14))
  const rent = made.createRadioGroup('Rent')
  for (const [n, option] of ['Weekly', 'Monthly'].entries()) rent.addOptionToPage(option, first, at(60 + n * 100, 470, 14, 14))
  const deposit = made.createTextField('Deposit')
  deposit.setText('1,200.00')
  deposit.addToPage(first, at(60, 420, 120, 22))
  made.createTextField('Second tenant').addToPage(last, at(60, 400, 240, 22))
  more(doc)
  return Buffer.from(await doc.save({ updateFieldAppearances: false })) // or pdf-lib drops an XFA form
}
const EMPTY = ['', '', '', '', false, false, false, '1,200.00']

test('a form is filled in from the keyboard, undone a field at a time, and there after a reload', async ({ page }) => {
  await open(page, 'Tenancy', await tenancy())
  const { keyboard } = page
  const type = async (label: string, text: string) => {
    await keyboard.press('Tab')
    await expect(fieldOn(page, label)).toBeFocused()
    await keyboard.type(text)
  }
  await expect.poll(() => heldIn(page)).toEqual(EMPTY)
  await type('Full name', 'Zoë Ink')
  await type('Date of birth', '1403199100') // it takes eight
  await type('Notes', 'A cat.\nAnd a car.')
  await type('State', 'Te') // as far as Texas
  await type('I have a pet', ' ')
  await type('Rent: Weekly', ' ')
  await keyboard.press('ArrowRight')
  await expect(fieldOn(page, 'Rent: Monthly')).toBeFocused()
  await type('Deposit', '') // the group was one stop
  await type('Second tenant', 'Al') // on a page that wasn't drawn
  await expect(fieldOn(page, 'Second tenant')).toBeInViewport()
  await expect(fieldOn(page, 'Deposit')).toHaveCount(0)
  await keyboard.press('Shift+Tab')
  await expect(fieldOn(page, 'Deposit')).toBeFocused()
  const full = ['Zoë Ink', '14031991', 'A cat.\nAnd a car.', 'Texas', true, false, true, '1,200.00']
  expect(await heldIn(page)).toEqual(full)

  // What is typed and taken out again leaves the visit before it a step of its own.
  await fieldOn(page, 'Full name').focus()
  await keyboard.press('End')
  await keyboard.type('x')
  await keyboard.press('Backspace')
  await keyboard.type('y')
  expect((await heldIn(page))[0]).toBe('Zoë Inky')
  await keyboard.press('Control+z')
  await expect.poll(() => heldIn(page)).toEqual(full)
  await fieldOn(page, 'Deposit').focus()

  // Each visit to a field is one step.
  const steps = [full, full.with(5, true).with(6, false), full.with(6, false), full.with(4, false).with(6, false), [...full.slice(0, 3), ...EMPTY.slice(3)], [...full.slice(0, 2), ...EMPTY.slice(2)], [full[0], ...EMPTY.slice(1)], EMPTY]
  for (const step of steps) {
    await keyboard.press('Control+z')
    await expect.poll(() => heldIn(page)).toEqual(step)
  }
  await expect(undo(page)).toBeDisabled()
  for (const step of steps.toReversed().slice(1)) {
    await keyboard.press('Control+y')
    await expect.poll(() => heldIn(page)).toEqual(step)
  }
  await expect(fieldOn(page, 'Deposit')).toBeFocused()
  await saved(page)
  await page.reload()
  await expect.poll(() => heldIn(page)).toEqual(full)
  await undo(page).click()
  await expect(fieldOn(page, 'Rent: Weekly')).toBeChecked()

  // However long, all of it is in view while it is typed, as it will be drawn.
  const called = fieldOn(page, 'Full name')
  await called.fill('1'.repeat(80))
  expect(await called.evaluate((one) => one.scrollWidth - one.clientWidth)).toBeLessThanOrEqual(1)
})

/** A form with every kind of field on each page: cropped and turned each way, and one where a point counts double. */
async function everyKind() {
  const doc = await PDFDocument.create()
  const made = doc.getForm()
  for (const [index, turn] of [0, 90, 180, 270, 0].entries()) {
    const number = index + 1
    const double = number === 5
    const sheet = doc.addPage(double ? [306, 396] : [612, 792])
    const [left, bottom, right, top] = double ? [0, 0, 306, 396] : [40, 60, 540, 700]
    if (double) sheet.node.set(PDFName.of('UserUnit'), doc.context.obj(2))
    else sheet.setCropBox(left, bottom, right - left, top - bottom)
    sheet.setRotation(degrees(turn))
    const unit = double ? 0.5 : 1
    /** By where its top left corner is on the page as it is shown. */
    const at = (across: number, down: number, width: number, height: number) => {
      const [a, d] = [across * unit, (down + height) * unit]
      const corners: Record<number, [number, number]> = { 0: [left + a, top - d], 90: [left + d, bottom + a], 180: [right - a, bottom + d], 270: [right - d, top - a] }
      const [x, y] = corners[turn]
      return { x, y, width: width * unit, height: height * unit, rotate: degrees(turn), borderWidth: unit, borderColor: rgb(0.4, 0.4, 0.4) }
    }
    const called = made.createTextField(`Name ${number}`)
    called.setAlignment([TextAlignment.Left, TextAlignment.Center, TextAlignment.Right][index % 3])
    called.addToPage(sheet, at(40, 40, 300, 24))
    const code = made.createTextField(`Code ${number}`)
    code.setMaxLength(8)
    code.enableCombing()
    code.addToPage(sheet, at(40, 90, 200, 24))
    const notes = made.createTextField(`Notes ${number}`)
    notes.enableMultiline()
    notes.addToPage(sheet, at(40, 140, 300, 60))
    const state = made.createDropdown(`State ${number}`)
    state.addOptions(['California', 'New York'])
    state.addToPage(sheet, at(40, 230, 200, 24))
    const pet = made.createCheckBox(`Pet ${number}`)
    pet.addToPage(sheet, at(40, 290, 30, 30))
    const bare = made.createCheckBox(`Bare ${number}`)
    bare.addToPage(sheet, at(100, 290, 30, 30))
    for (const widget of bare.acroField.getWidgets()) widget.dict.delete(PDFName.of('AP')) // so OpenInk draws it
    const rent = made.createRadioGroup(`Rent ${number}`)
    for (const [n, option] of ['Weekly', 'Monthly'].entries()) rent.addOptionToPage(option, sheet, at(160 + n * 60, 290, 30, 30))
  }
  return Buffer.from(await doc.save({ updateFieldAppearances: false }))
}

for (const flatten of [true, false]) test(`the finished PDF shows the form as it was filled in, on pages of every kind${flatten ? '' : ', still to be changed'}`, async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 1400 })
  await open(page, 'Form', await everyKind())
  const pages = [1, 2, 3, 4, 5]
  const [blank, before]: number[][][] = [[], []]
  for (const number of pages) {
    blank.push(await darkness(page, number))
    await fieldOn(page, `Name ${number}`).fill('Zoë Ink-Moreau and partners')
    await fieldOn(page, `Code ${number}`).fill('AB12WXYZ')
    await fieldOn(page, `Notes ${number}`).fill('The second bedroom will be used as an office, and the car\nneeds a place to park that is near the entrance, if there is one.')
    await fieldOn(page, `State ${number}`).selectOption('New York')
    for (const label of ['Pet', 'Bare', 'Rent']) await fieldOn(page, `${label} ${number}${label === 'Rent' ? ': Monthly' : ''}`).check()
    before.push(await darkness(page, number))
  }
  await saved(page)

  const { name, buffer } = await finish(page, async (dialog) => {
    await expect(dialog).toContainText('35 form fields on 5 pages.')
    await expect(dialog).not.toContainText('Nothing is on')
    if (!flatten) await dialog.getByRole('checkbox', { name: 'Flatten' }).uncheck()
  })
  expect(await fieldsIn(buffer)).toHaveLength(flatten ? 0 : 35)
  if (!flatten) {
    const copy = (await PDFDocument.load(buffer)).getForm()
    expect(copy.getTextField('Code 4').getText()).toBe('AB12WXYZ')
    expect(copy.getDropdown('State 4').getSelected()).toEqual(['New York'])
    expect([copy.getCheckBox('Pet 4').isChecked(), copy.getCheckBox('Bare 4').isChecked()]).toEqual([true, true])
    expect(copy.getRadioGroup('Rent 4').getSelected()).toBe('Monthly')
  }
  mkdirSync(outDir, { recursive: true })
  const at = path.join(outDir, `app-form-${flatten ? 'flat' : 'fields'}.pdf`)
  writeFileSync(at, buffer)
  checkSignedPdf(at)

  await page.goto('/')
  await choose(page, name, buffer)
  await expect(page.getByRole('heading', { name: 'Form - signed' })).toBeVisible()
  await expect(pageOne(page)).toBeVisible()
  await expect(form(page)).toHaveCount(flatten ? 0 : 1)
  for (const number of pages) expectSame(await darkness(page, number), before[number - 1], number, blank[number - 1])
})

test('what is filled in stays with its page: turned, deleted, and brought back', async ({ page }) => {
  await open(page, 'Tenancy', await tenancy())
  await fieldOn(page, 'Full name').fill('Zoe Ink')
  await fieldOn(page, 'I have a pet').check()
  await saved(page)
  await pageTool(page, 'Turn page 1').click()
  await expect(fieldOn(page, 'Full name')).toHaveValue('Zoe Ink')
  await expect.poll(async () => (await boxOf(fieldOn(page, 'Full name'))).height).toBeGreaterThan(100)
  await pageTool(page, 'Delete page 1').click()
  await expect(page.getByText('of 3')).toBeVisible()
  await expect(fieldOn(page, 'Full name')).toHaveCount(0)
  await saved(page)
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(finishDialog(page)).toContainText('Nothing is on this document yet.')
  await finishDialog(page).getByRole('button', { name: 'Close' }).first().click()

  await undo(page).click()
  await expect(fieldOn(page, 'Full name')).toHaveValue('Zoe Ink')
  await expect(fieldOn(page, 'I have a pet')).toBeChecked()
  await saved(page)
  const { buffer } = await finish(page, (dialog) => expect(dialog).toContainText('2 form fields on 1 page.'))
  expect(await fieldsIn(buffer)).toEqual(['Date of birth', 'Notes', 'State', 'Rent', 'Deposit', 'Second tenant'])
})

test('a second tab shows a form as it is filled in, and cannot change it', async ({ page, context }) => {
  await open(page, 'Tenancy', await tenancy())
  await fieldOn(page, 'Full name').fill('Zoe Ink')
  await fieldOn(page, 'Rent: Monthly').check()
  await saved(page)
  const other = await context.newPage()
  await other.goto(page.url())
  await expect(other.getByText('This document is open in another tab.')).toBeVisible()
  await expect.poll(() => heldIn(other)).toEqual(EMPTY.with(0, 'Zoe Ink').with(6, true))
  for (const label of ['Full name', 'State', 'I have a pet', 'Rent: Weekly']) await expect(fieldOn(other, label)).toBeDisabled()
  await page.close()
  await expect(fieldOn(other, 'Full name')).toBeEnabled()
})

test('makes no finished copy without what was filled in, when the form cannot be read again', async ({ page }) => {
  await page.addInitScript(() => {
    const later = window.setTimeout
    // The limit on reading the form, which only ends a promise, and not the one on the renderer.
    const isLimit = (run: () => void, ms?: number) => ms === 5_000 && String(run).includes('[native code]') && sessionStorage.getItem('slow') !== null
    Object.assign(window, { setTimeout: (run: () => void, ms?: number, ...rest: unknown[]) => later(run, isLimit(run, ms) ? 0 : ms, ...rest) })
  })
  await open(page, 'Tenancy', await tenancy())
  await fieldOn(page, 'Full name').fill('Jane Doe')
  await saved(page)
  await page.evaluate(() => sessionStorage.setItem('slow', ''))
  await page.reload()
  await expect(page.getByText("Some fields on this form can't be filled in here.")).toBeVisible()
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(finishDialog(page)).toContainText("OpenInk can't show everything you filled in on this form right now")
  await expect(finishDialog(page).getByRole('button')).toHaveText(['Close'])

  await page.evaluate(() => sessionStorage.clear())
  await page.reload()
  await expect(fieldOn(page, 'Full name')).toHaveValue('Jane Doe')
  const { buffer } = await finish(page)
  expect(buffer.length).toBeGreaterThan(0)
})

test('says when a form is of a kind it leaves out, and when some of it cannot be filled in', async ({ page }) => {
  await open(page, 'Kinds', await tenancy((doc) => {
    const list = doc.getForm().createOptionList('Pick some')
    list.addOptions(['One', 'Two'])
    list.addToPage(doc.getPages()[0], { x: 60, y: 300, width: 100, height: 40 })
    doc.catalog.getAcroForm()!.dict.set(PDFName.of('XFA'), doc.context.register(doc.context.stream('<xdp/>')))
  }))
  await expect(page.getByText('This PDF has an XFA form, a kind that few apps can show. OpenInk leaves it out')).toBeVisible()
  await expect(page.getByText("Some fields on this form can't be filled in here.")).toBeVisible()
  await expect.poll(() => heldIn(page)).toEqual(EMPTY)
})

test('a tool goes over a form field, what is placed there can be chosen and moved, and the field still works', async ({ page }) => {
  await open(page, 'Tenancy', await tenancy())
  const name = fieldOn(page, 'Full name')
  const { x, y, width, height } = await boxOf(name)
  await chooseTool(page, 'Cross')
  await page.mouse.click(x + 40, y + height / 2)
  const cross = named(page, 'Cross, page 1')
  await expect(cross).toBeFocused()
  await name.click({ position: { x: width - 20, y: height / 2 } })
  await expect(name).toBeFocused()
  await isChosen(cross, false)
  await page.keyboard.type('x') // a letter that would choose a tool elsewhere
  await expect(name).toHaveValue('x')
  await expect(cross).toHaveCount(1)
  await cross.click()
  await isChosen(cross)
  await expect(name).not.toBeFocused()
  const from = await middle(cross)
  await page.mouse.move(from[0], from[1])
  await page.mouse.down()
  await page.mouse.move(from[0] + 30, from[1] + 200, { steps: 5 })
  await page.mouse.up()
  expect(await middle(cross)).toEqual(near([from[0] + 30, from[1] + 200]))
  await expect(name).toHaveValue('x')
})

test('a place that the form has a field for is not suggested as well', async ({ page }) => {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const sheet = doc.addPage([612, 792])
  for (const y of [500, 400]) sheet.drawText('Date: ______________________', { x: 72, y, size: 12, font })
  doc.getForm().createTextField('Date').addToPage(sheet, { x: 104, y: 497, width: 145, height: 16 })
  await open(page, 'Dates', Buffer.from(await doc.save()))
  await chooseTool(page, 'Suggest spots')
  await expect(suggestions(page)).toContainText('1 place to fill in, on page 1.')
  await expect(spots(page)).toHaveCount(1)
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })

  test('Settings fits, and imports a certificate', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('link', { name: 'Settings' }).tap()
    await expect(await importOne(page)).toBeHidden()
    await expect(section(page, 'Certificate')).toContainText('Example Middle')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
  })

  test('adds another PDF', async ({ page }) => {
    await open(page, 'First', await shapes())
    await addPdf(page, 'Second.pdf', await wide())
    const asked = page.getByRole('dialog', { name: 'Add Second.pdf' })
    await asked.getByRole('button', { name: 'At the end' }).tap()
    await haveOrder(page, ONE, TWO, THREE, ADDED, ADDED)
    await saved(page)
  })

  test('a form is filled in with a finger', async ({ page }) => {
    await open(page, 'Tenancy', await tenancy())
    const name = fieldOn(page, 'Full name')
    await name.tap()
    await expect(name).toBeFocused()
    await page.keyboard.type('Zoe Ink')
    await expect(name).toBeInViewport({ ratio: 0.9 })
    const size = (field: Locator) => field.evaluate((element) => parseFloat(getComputedStyle(element).fontSize))
    expect(await size(name)).toBeGreaterThanOrEqual(16) // or iOS zooms the whole app

    // Beside the box, which is smaller than a finger.
    const pet = fieldOn(page, 'I have a pet')
    await pet.scrollIntoViewIfNeeded()
    const { x, y, width, height } = await boxOf(pet)
    await page.touchscreen.tap(x + width + 4, y + height / 2)
    await expect(pet).toBeChecked()
    await fieldOn(page, 'State').selectOption('Texas')
    expect(await size(fieldOn(page, 'State'))).toBeGreaterThanOrEqual(16)
    await saved(page)
    const { buffer } = await finish(page, (dialog) => expect(dialog).toContainText('3 form fields on 1 page.'))
    expect(await fieldsIn(buffer)).toEqual(['Date of birth', 'Notes', 'Rent', 'Deposit', 'Second tenant'])
  })

  test('signs with a finger: a swipe over a signature scrolls, and once it is chosen a drag moves it', async ({ page }) => {
    const cdp = await page.context().newCDPSession(page)
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', ...touchPoints: { x: number; y: number }[]) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints })
    const swipe = async (from: number[], to: number[]) => {
      await touch('touchStart', { x: from[0], y: from[1] })
      for (let step = 1; step <= 8; step++) {
        await touch('touchMove', { x: from[0] + ((to[0] - from[0]) * step) / 8, y: from[1] + ((to[1] - from[1]) * step) / 8 })
      }
      await page.waitForTimeout(100) // a finger stops before it lifts; one that doesn't flings, and the next tap only ends that
      await touch('touchEnd')
    }

    await open(page, 'Phone', await pdf())
    await tool(page).tap()
    await page.getByRole('button', { name: 'Skip' }).tap()
    const canvas = pad(page).getByRole('img', { name: 'Signature pad' })
    await canvas.hover()
    const box = (await canvas.boundingBox())!
    await swipe([box.x + 60, box.y + 120], [box.x + 260, box.y + 70])
    await pad(page).getByRole('button', { name: 'Use signature' }).tap()
    await expect(pad(page)).toBeHidden()
    await expect(page.getByText('Tap where your signature goes.')).toBeVisible()
    await page.touchscreen.tap(180, 300)
    const item = placed(page)
    expect(await middle(ink(item))).toEqual(near([180, 300]))

    await swipe([180, 300], [220, 380]) // it was chosen as it was placed
    await expect.poll(() => middle(ink(item))).toEqual(near([220, 380]))

    await page.touchscreen.tap(60, 200) // the page: nothing is chosen
    await expect(page.getByRole('button', { name: 'Delete signature' })).toHaveCount(0)
    await swipe([220, 380], [220, 250])
    await expect.poll(() => region(page).evaluate((element) => element.scrollTop)).toBeGreaterThan(80)
    await saved(page)
    const [{ x, w }] = await storedItems(page)
    expect((x + w / 2) * (359 / 612) + 8).toBeCloseTo(220, 0) // and it didn't move

    await item.tap()
    await page.getByRole('button', { name: 'Delete signature' }).tap()
    await expect(item).toHaveCount(0)
  })

  test('properties are a sheet that leaves the item in view, and closing it goes back to the item', async ({ page }) => {
    await open(page, 'Sheet', await pdf(1))
    const tools = page.getByRole('region', { name: 'Tools' })
    await tools.getByRole('button', { name: 'More' }).tap()
    await tools.getByRole('button', { name: 'Name' }).tap()
    await page.getByLabel('Full name').fill('Zoe Ink')
    await page.getByRole('button', { name: 'Continue' }).tap()
    await expect(page.getByRole('dialog')).toBeHidden() // a tap is lost on it until it has gone
    await expect(page.getByText('Tap where your name goes.')).toBeVisible()
    await page.touchscreen.tap(180, 400) // where the sheet will be
    const item = named(page, 'Name, page 1: Zoe Ink')
    await expect(item).toBeFocused()

    const sheet = properties(page)
    await expect(sheet).toBeHidden()
    for (const close of [() => page.keyboard.press('Escape'), () => sheet.getByRole('button', { name: 'Close' }).tap()]) {
      await named(page, 'Properties').tap()
      await expect(sheet).toBeFocused()
      await expect(tools).toBeHidden()
      await expect(item).toBeInViewport({ ratio: 1 })
      await close()
      await expect(sheet).toBeHidden()
      await expect(item).toBeFocused()
      await expect(tools).toBeVisible()
    }

    await named(page, 'Properties').tap()
    await sheet.getByRole('button', { name: 'Delete' }).tap()
    await expect(item).toHaveCount(0)
    await expect(sheet).toBeHidden()
    await expect(region(page)).toBeFocused()
  })

  test('suggested spots are under More, and filled in with a tap', async ({ page }) => {
    await page.clock.setFixedTime(new Date(2026, 8, 7, 12))
    await open(page, 'Offer', contract('04-offer-letter'))
    await page.getByRole('button', { name: 'More' }).tap()
    await page.getByRole('button', { name: 'Suggest spots', exact: true }).tap()
    await expect(suggestions(page)).toContainText('4 places to fill in, on page 2.')
    const spot = named(page, 'Fill in: Date, page 2')
    await expect(spot).toBeInViewport({ ratio: 1 })
    await spot.tap()
    await expect(named(page, 'Date, page 2: 7 Sep 2026')).toBeVisible()
    await expect(suggestions(page)).toContainText('3 places to fill in, on page 2.')
  })

  test('a finger places a cover with a tap, and draws on the page', async ({ page }) => {
    await open(page, 'Finger', await pdf(1))
    const tools = page.getByRole('region', { name: 'Tools' })
    await tools.getByRole('button', { name: 'More' }).tap()
    await tools.getByRole('button', { name: 'Whiteout' }).tap()
    await expect(page.getByText('Tap where the whiteout goes.')).toBeVisible()
    await expect(tools.getByRole('button', { name: 'Draw' })).toBeHidden() // More has closed, as the page needs the room
    await page.touchscreen.tap(180, 200)
    await expect(named(page, 'Whiteout, page 1')).toBeFocused()
    await tools.getByRole('button', { name: 'More' }).tap()
    await tools.getByRole('button', { name: 'Draw' }).tap()
    await expect(page.getByText('Draw on the page.')).toBeVisible()
    const cdp = await page.context().newCDPSession(page)
    for (const [type, ...points] of [['touchStart', 100, 300], ['touchMove', 150, 320], ['touchMove', 220, 300], ['touchEnd']] as const) {
      await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.length ? [{ x: points[0]!, y: points[1]! }] : [] })
    }
    const drawing = named(page, 'Drawing, page 1')
    await expect(drawing).toBeVisible()
    expect((await boxOf(drawing.locator('svg'))).width).toBeGreaterThan(115)
    await named(page, 'Done').tap() // at once, though the finger was still moving as it lifted
    await expect(page.getByText('Draw on the page.')).toBeHidden()
  })

  test('a check is one tap away, and text is written large enough to read', async ({ page }) => {
    await open(page, 'Phone text', await pdf(1))
    const tools = page.getByRole('region', { name: 'Tools' })
    const row = await tools.getByRole('button').evaluateAll((all) => all.filter((one) => one.getBoundingClientRect().width).map((one) => [one.getBoundingClientRect().left, one.textContent] as const).sort((a, b) => a[0] - b[0]).map(([, says]) => says))
    expect(row).toEqual(['Signature', 'Initials', 'Date', 'Text', 'Check', 'More'])
    await tools.getByRole('button', { name: 'Text' }).tap()
    await page.touchscreen.tap(180, 300)
    const box = writing(page)
    await expect(box).toBeFocused()
    await expect.poll(() => box.evaluate((area) => parseFloat(getComputedStyle(area).fontSize))).toBeGreaterThanOrEqual(16)
    expect((await middle(box))[1]).toBeCloseTo(300, 0) // where it was tapped, also after the zoom
    await page.keyboard.type('Hello')
    await page.touchscreen.tap(60, 500)
    await expect(box).toHaveCount(0)
    await named(page, 'Text, page 1: Hello').tap()
    await page.getByRole('button', { name: 'Edit text' }).tap()
    await expect(writing(page)).toHaveValue('Hello')
  })

  test('properties stay open while their item is scrolled far away, and closing them brings back the tools', async ({ page }) => {
    await page.clock.setFixedTime(new Date(2026, 8, 7, 12))
    await open(page, 'Far', await pdf(12))
    const tools = page.getByRole('region', { name: 'Tools' })
    await tools.getByRole('button', { name: 'Date' }).tap()
    await expect(page.getByText('Tap where the date goes.')).toBeVisible()
    await page.touchscreen.tap(180, 300)
    await expect(named(page, 'Date, page 1: 7 Sep 2026')).toBeFocused()
    await named(page, 'Properties').tap()
    const sheet = properties(page)
    await expect(sheet).toBeFocused()

    await region(page).evaluate((element) => (element.scrollTop = element.scrollHeight))
    await expect(named(page, 'Date, page 1: 7 Sep 2026')).toHaveCount(0) // its page isn't drawn any more
    await expect(sheet).toBeVisible()
    await sheet.getByLabel('Format').selectOption('yyyy-MM-dd')
    await sheet.getByRole('button', { name: 'Close' }).tap()
    await expect(sheet).toBeHidden()
    await expect(tools).toBeVisible()
    await expect(region(page)).toBeFocused()
    await region(page).evaluate((element) => (element.scrollTop = 0))
    await expect(named(page, 'Date, page 1: 2026-09-07')).toBeVisible()
  })

  test('a tool dragged up from the bar places its item, and a long press opens the menu', async ({ page }) => {
    await page.clock.setFixedTime(new Date(2026, 8, 7, 12))
    const cdp = await page.context().newCDPSession(page)
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', ...touchPoints: { x: number; y: number }[]) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints })
    await open(page, 'Hold', await pdf(1))
    const from = await middle(page.getByRole('region', { name: 'Tools' }).getByRole('button', { name: 'Date' }))
    await touch('touchStart', { x: from[0], y: from[1] })
    for (let step = 1; step <= 8; step++) {
      await touch('touchMove', { x: from[0] + ((180 - from[0]) * step) / 8, y: from[1] + ((300 - from[1]) * step) / 8 })
    }
    await expect(page.locator('[data-ghost]')).toBeVisible()
    await page.waitForTimeout(100) // or it flings, and the next tap only ends that
    await touch('touchEnd')
    await expect(dates(page)).toBeFocused()
    expect(await middle(dates(page))).toEqual(near([180, 300]))

    await page.touchscreen.tap(60, 200) // the page: nothing is chosen
    await isChosen(dates(page), false)
    const [x, y] = await middle(dates(page))
    await touch('touchStart', { x, y })
    await page.waitForTimeout(900)
    await touch('touchEnd')
    const menu = page.getByRole('menu')
    await expect(menu).toBeVisible()
    await menu.getByRole('menuitem', { name: 'Duplicate' }).tap()
    await expect(menu).toBeHidden()
    await expect(dates(page)).toHaveCount(2)
    await expect(dates(page).nth(1)).toBeFocused()
  })
})

/** Makes a backup from a section of Settings, which is open, and gives back where its file is. */
async function backUp(page: Page, from: 'Data' | 'Certificate', passphrase = PASSPHRASE) {
  await section(page, from)
    .getByRole('button', { name: from === 'Data' ? 'Back up everything' : 'Back up my certificate' })
    .click()
  const dialog = page.getByRole('dialog')
  for (const field of await dialog.locator('input[type=password]').all()) await field.fill(passphrase)
  const downloading = page.waitForEvent('download')
  await dialog.getByRole('button', { name: 'Back up', exact: true }).click()
  const file = await downloading
  await expect(section(page, from).getByRole('status')).toHaveText('Backup made')
  mkdirSync(outDir, { recursive: true })
  const at = path.join(outDir, file.suggestedFilename())
  await file.saveAs(at)
  return at
}
/** What Settings, which is open, says of the certificate, its fingerprint too. */
const certificateIn = (page: Page) => section(page, 'Certificate').locator('dl').innerText()

test('a backup of everything brings it all back on another device, and takes the place of what is there', async ({ page, browser }) => {
  await open(page, 'Lease', await pdf(1))
  await placeDate(page, 600, 300)
  await saved(page)
  await finish(page)
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  const items = await storedItems(page)
  await openSettings(page)

  const data = section(page, 'Data')
  await data.getByRole('button', { name: 'Back up everything' }).click()
  const dialog = page.getByRole('dialog', { name: 'Back up everything' })
  await dialog.getByLabel('New passphrase').fill('short')
  await dialog.getByRole('button', { name: 'Back up', exact: true }).click()
  await expect(dialog).toContainText('Use at least 8 characters.')
  await expect(dialog.getByLabel('New passphrase')).toBeFocused()
  await dialog.getByLabel('New passphrase').fill(PASSPHRASE)
  await dialog.getByLabel('Repeat the passphrase').fill('correct house')
  await dialog.getByRole('button', { name: 'Back up', exact: true }).click()
  await expect(dialog).toContainText("These don't match.")
  // One that fails for no field's sake leaves the keyboard in the dialog, also after Enter in a field.
  await page.evaluate(() => {
    const { encrypt } = crypto.subtle
    crypto.subtle.encrypt = () => {
      crypto.subtle.encrypt = encrypt
      return Promise.reject(new Error('no'))
    }
  })
  await dialog.getByLabel('Repeat the passphrase').fill(PASSPHRASE)
  await dialog.getByLabel('Repeat the passphrase').press('Enter')
  await expect(dialog.getByRole('alert')).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Back up', exact: true })).toBeFocused()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(data.getByRole('button', { name: 'Back up everything' })).toBeFocused()
  const file = await backUp(page, 'Data')
  expect(path.basename(file)).toMatch(/^OpenInk backup \d{4}-\d\d-\d\d\.openink$/)
  expect(readFileSync(file).includes('Lease')).toBe(false)

  const context = await browser.newContext()
  const there = await context.newPage()
  await open(there, 'Other', await pdf(1))
  const tab = await context.newPage() // which shows what is about to be replaced
  await tab.goto('/')
  await expect(card(tab, 'Other')).toBeVisible()
  await openSettings(there)
  await section(there, 'Data').getByRole('button', { name: 'Restore a backup' }).click()
  const restore = there.getByRole('dialog')
  const check = restore.getByRole('button', { name: 'Check backup' })
  await check.click()
  await expect(restore).toContainText('Choose a file.')
  await restore.getByLabel('Backup file').setInputFiles({ name: 'a.openink', mimeType: '', buffer: Buffer.from('not one') })
  await check.click()
  await expect(restore).toContainText("This isn't an OpenInk backup.")
  await restore.getByLabel('Backup file').setInputFiles(file)
  await restore.getByLabel('Backup passphrase').fill('wrong horse')
  await check.click()
  await expect(restore).toContainText("This passphrase doesn't open the backup.")
  await restore.getByLabel('Backup passphrase').fill(PASSPHRASE)
  await check.click()
  await expect(restore).toContainText('has 1 document.')
  await restore.getByRole('button', { name: 'Replace everything' }).click()

  await expect(card(there, 'Lease')).toContainText('Signed')
  await expect(card(there, 'Other')).toHaveCount(0)
  await expect(card(tab, 'Lease')).toBeVisible() // the other tab changed by itself
  await card(there, 'Lease').getByRole('link').click()
  await expect(pageOne(there)).toBeVisible()
  expect(await storedItems(there)).toEqual(items)
  // The certificate that OpenInk made signs here too, and it's the same one.
  await placeDate(there, 600, 420)
  await saved(there)
  const { buffer } = await finish(there)
  const at = path.join(outDir, 'app-restored.pdf')
  writeFileSync(at, buffer)
  expect(checkSignedPdf(at).pdfsig).toContain('Jane Doe')
  await openSettings(there)
  expect(await certificateIn(there)).toBe(await certificateIn(page))
  await context.close()
})

test('a certificate goes to another device in its own backup, made here or brought', async ({ page, browser }) => {
  await openSettings(page)
  const context = await browser.newContext()
  const there = await context.newPage()
  await openSettings(there)
  const bring = async (file: string, passphrase: string) => {
    await section(there, 'Certificate').getByRole('button', { name: 'Import a certificate' }).click()
    const dialog = there.getByRole('dialog', { name: 'Import a certificate' })
    await dialog.getByLabel('Certificate file').setInputFiles(file)
    await expect(dialog.getByLabel('New passphrase')).toHaveCount(0)
    await dialog.getByLabel('Backup passphrase').fill(passphrase)
    await dialog.getByRole('button', { name: 'Import', exact: true }).click()
    return dialog
  }
  const same = async () => expect(await certificateIn(there)).toBe(await certificateIn(page))

  await expect(await importOne(page)).toBeHidden()
  const brought = await backUp(page, 'Certificate')
  const dialog = await bring(brought, 'wrong horse')
  await expect(dialog).toContainText("This passphrase doesn't open the backup.")
  await dialog.getByLabel('Backup passphrase').fill(PASSPHRASE)
  await dialog.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(section(there, 'Certificate')).toContainText('Example Middle')
  await same()

  await section(page, 'Certificate').getByRole('button', { name: 'Make a new one' }).click()
  const make = page.getByRole('dialog')
  await make.getByLabel('Full name').fill('Jane Doe')
  await make.getByLabel('Email').fill('jane@example.com')
  await make.locator('button[type=submit]').click()
  await expect(make).toBeHidden()
  await expect(await bring(await backUp(page, 'Certificate', 'another horse'), 'another horse')).toBeHidden()
  await expect(section(there, 'Certificate')).toContainText('jane@example.com')
  await same()
  await context.close()
})

test('Help answers what people ask, and leads to where it is done', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('link', { name: 'Help' }).click()
  await expect(page).toHaveTitle('Help · OpenInk')
  const files = page.getByRole('region', { name: 'Your files' })
  const answer = files.getByRole('link', { name: 'Back up' })
  await expect(answer).toBeHidden()
  await files.getByText('Can I lose them?').click()
  await answer.click()
  await expect(page.getByRole('heading', { name: 'Data' })).toBeFocused()
  await page.getByRole('region', { name: 'About' }).getByRole('link', { name: 'Help' }).click()
  await page.getByText('Tools', { exact: true }).click()
  await expect(page.getByRole('definition').filter({ hasText: 'Whiteout' })).toBeVisible()
})

test('Ctrl+K finds every tool and screen by name, and only where nothing else is asked', async ({ page }) => {
  await page.goto('/')
  const palette = page.getByRole('dialog', { name: 'Commands' })
  const input = palette.getByRole('combobox')
  const options = palette.getByRole('option')
  await expect(page.getByText('Choose a file', { exact: true })).toBeVisible()
  await page.keyboard.press('Control+k')
  await expect(options).toHaveText(['Open a PDF', 'Verify a PDF', 'Settings', 'Back up or restore', 'Help'])
  await page.keyboard.press('Control+k')
  await expect(palette).toBeHidden()

  await open(page, 'Lease', await pdf(1))
  await page.keyboard.press('Control+k')
  await input.fill('zzz')
  await expect(palette).toContainText('No tool or screen matches that.')
  await page.keyboard.press('Enter')
  await input.fill('ate')
  await expect(options.first()).toHaveText('DateD')
  await page.keyboard.press('Enter')
  await expect(palette).toBeHidden()
  await expect(dates(page).or(page.getByRole('button', { name: /^Date, page 1/ }))).toHaveCount(1)
  await saved(page)

  // Its keys are its own: this takes back what was typed, not the date.
  await page.keyboard.press('Control+k')
  await input.fill('und')
  await page.keyboard.press('Control+z')
  expect((await storedItems(page)).length).toBe(1)
  await input.fill('undo')
  await expect(input).toHaveAttribute('aria-activedescendant', /./)
  await options.first().click()
  await expect.poll(async () => (await storedItems(page)).length).toBe(0)

  // Not over a dialog.
  await page.getByRole('button', { name: 'Signature', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Control+k')
  await expect(palette).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.keyboard.press('Control+k')
  await input.fill('back')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { name: 'Data', exact: true })).toBeFocused()
})

test.describe('the first time', () => {
  test.use({ storageState: { cookies: [], origins: [] } })

  test('three cards say how it goes, once, and a PDF can be dropped over them', async ({ page }) => {
    const welcome = page.getByRole('dialog', { name: 'Sign a PDF in three steps' })
    await page.goto('/')
    await expect(welcome.getByRole('listitem')).toHaveCount(3)
    await page.reload()
    await welcome.getByRole('button', { name: 'Get started' }).click()
    await expect(welcome).toBeHidden()
    await page.reload()
    await expect(page.getByText('Choose a file', { exact: true })).toBeVisible()
    await expect(welcome).toHaveCount(0)

    // Again after everything is deleted.
    await openSettings(page)
    await section(page, 'Data').getByRole('button', { name: 'Delete everything' }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete everything' }).click()
    await expect(welcome).toBeVisible()
    const data = await page.evaluateHandle((bytes) => {
      const data = new DataTransfer()
      data.items.add(new File([new Uint8Array(bytes)], 'Dropped.pdf', { type: 'application/pdf' }))
      return data
    }, [...(await pdf(1))])
    await welcome.dispatchEvent('drop', { dataTransfer: data })
    await expect(pageOne(page)).toBeVisible()
  })
})
