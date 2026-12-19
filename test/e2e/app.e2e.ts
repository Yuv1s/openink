import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { degrees, PDFDocument, PDFName, StandardFonts } from '@cantoo/pdf-lib'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { createSelfSignedCertificate, createSessionId, normalizePdf, signPdf } from '../../src/lib/sign'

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
const choose = (page: Page, name: string, buffer: Buffer) => page.locator('input[type=file]').setInputFiles(file(name, buffer))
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
          const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height)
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
  await expect(async () => {
    await page.goto('/')
    await expect(card(page, 'Open to all').locator('img')).toBeVisible({ timeout: 1000 })
  }).toPass()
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

test("says so when it can't tell whether a PDF is signed", async ({ page }) => {
  // Its one signature field is there, but the xref points at nothing where the signature should be.
  const doc = await PDFDocument.load(await pdf(1))
  const signature = doc.context.register(doc.context.obj({ Type: 'Sig' }))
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
  await expect(page.getByText("OpenInk couldn't check whether this PDF is already signed.")).toBeVisible()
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
  const notice = page.getByText('This browser may clear this document if your device runs low on space. Keep your own copy of the file.')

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
  await page.getByRole('button', { name: 'Download Keep' }).click()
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

// Signing: drawing a signature, placing it and changing where it is.

const region = (page: Page) => page.getByRole('region', { name: 'Document' })
const tool = (page: Page) => page.getByRole('button', { name: 'Signature', exact: true })
const pad = (page: Page) => page.getByRole('dialog', { name: 'Draw your signature' })
const placed = (page: Page, number = 1) => page.getByRole('button', { name: `Signature, page ${number}` })
const undo = (page: Page) => page.getByRole('button', { name: 'Undo', exact: true })
const saved = (page: Page) => expect(page.getByText('Saved', { exact: true })).toBeAttached()

const STROKES = [
  [[0.2, 0.6], [0.3, 0.25], [0.35, 0.7], [0.45, 0.4], [0.55, 0.65]],
  [[0.5, 0.5], [0.65, 0.35], [0.8, 0.55]],
]

/** Opens the pad and draws on it with the mouse. */
async function drawStrokes(page: Page) {
  await tool(page).click()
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

/** The middle of something, in the window, to the nearest half pixel. */
async function middle(target: Locator) {
  const { x, y, width, height } = (await target.boundingBox())!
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
  expect(await middle(item)).toEqual(near([600, 400]))
  // Cropped to the ink, drawn at print size, and no bigger than a paper form leaves room for.
  const [picture] = await item.locator('img').evaluateAll((images) =>
    (images as HTMLImageElement[]).map((image) => [image.naturalWidth, image.naturalHeight, image.width, image.height]),
  )
  expect(Math.max(picture[0], picture[1])).toBe(1600)
  expect(picture[0] / picture[1]).toBeCloseTo(picture[2] / picture[3], 1)
  expect(picture[2]).toBeLessThanOrEqual(214) // 160 points
  expect(picture[3]).toBeLessThanOrEqual(75) // 56 points

  await page.mouse.move(600, 400)
  await page.mouse.down()
  await page.mouse.move(700, 480, { steps: 5 })
  await page.mouse.up()
  await expect.poll(() => middle(item)).toEqual(near([700, 480]))
  // It is at the bottom of the view here, and what it offers isn't cut off.
  await expect(page.getByRole('button', { name: 'Delete signature' })).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('ArrowRight') // a point, 96/72 of a pixel
  await page.keyboard.press('Shift+ArrowDown')
  const end = near([700 + 4 / 3, 480 + 40 / 3])
  await expect.poll(() => middle(item)).toEqual(end)
  await saved(page)

  await page.reload()
  await expect(item).toBeVisible()
  expect(await middle(item)).toEqual(end)
  await page.keyboard.press('Control+z')
  await page.keyboard.press('Control+z')
  await expect.poll(() => middle(item)).toEqual(near([700, 480]))
  await undo(page).click()
  await expect.poll(() => middle(item)).toEqual(near([600, 400]))
  await undo(page).click()
  await expect(item).toHaveCount(0)
  await expect(undo(page)).toHaveAttribute('aria-disabled', 'true')
  for (let times = 0; times < 3; times++) await page.keyboard.press('Control+Shift+z')
  await page.keyboard.press('Control+y')
  await expect.poll(() => middle(item)).toEqual(end)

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

  await drawSignature(page)
  await page.keyboard.press('Enter')
  await expect(placed(page)).toBeFocused()
  expect(await middle(placed(page))).toEqual(near(await middle(region(page))))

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
  await page.mouse.move(600, second.y + 100, { steps: 5 })
  await page.mouse.up()
  await expect(placed(page, 2)).toBeFocused()
  expect(await middle(placed(page, 2))).toEqual(near([600, second.y + 100]))

  await page.mouse.down()
  await page.mouse.move(5, second.y + 100, { steps: 5 }) // beside the page
  await page.mouse.up()
  await expect.poll(async () => (await placed(page, 2).locator('img').boundingBox())!.x).toBeCloseTo(second.x, 0)
})

test('a signature reads upright on a page that is turned', async ({ page }) => {
  const doc = await PDFDocument.create()
  doc.addPage([612, 792]).setRotation(degrees(90))
  await open(page, 'Turned', Buffer.from(await doc.save()))
  await drawSignature(page)
  await page.mouse.click(500, 300)
  expect(await middle(placed(page))).toEqual(near([500, 300]))
  const { width, height } = (await placed(page).locator('img').boundingBox())!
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
  const ink = () =>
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
  expect(await ink()).toEqual([expect.closeTo(0.2, 1), expect.closeTo(0.8, 1)])
  await page.setViewportSize({ width: 375, height: 600 })
  await expect.poll(async () => (await ink())[1]).toBeLessThan(1)
  await expect.poll(async () => (await ink())[1]).toBeGreaterThan(0.9) // it only just fits, and all of it is there
  await page.setViewportSize({ width: 1280, height: 720 })

  await page.keyboard.press('Control+z')
  await expect.poll(async () => (await ink())[1]).toBeLessThan(0.4)
  await pad(page).getByRole('button', { name: 'Clear' }).click()
  expect(await ink()).toEqual([])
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
  expect(await middle(placed(other))).toEqual(near([600, 400 + 40 / 3]))
})

/** Has every write fail for want of room while `window.full` is there. */
const canFillUp = (page: Page) =>
  page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...record) {
      if ('full' in window) throw new DOMException('No room', 'QuotaExceededError')
      return put.apply(this, record)
    }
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

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })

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
    const canvas = pad(page).getByRole('img', { name: 'Signature pad' })
    await canvas.hover()
    const box = (await canvas.boundingBox())!
    await swipe([box.x + 60, box.y + 120], [box.x + 260, box.y + 70])
    await pad(page).getByRole('button', { name: 'Use signature' }).tap()
    await expect(pad(page)).toBeHidden()
    await expect(page.getByText('Tap where your signature goes.')).toBeVisible()
    await page.touchscreen.tap(180, 300)
    const item = placed(page)
    expect(await middle(item)).toEqual(near([180, 300]))

    await swipe([180, 300], [220, 380]) // it was chosen as it was placed
    await expect.poll(() => middle(item)).toEqual(near([220, 380]))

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
})
