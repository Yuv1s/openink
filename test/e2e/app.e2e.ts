import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { PDFDocument, PDFName, StandardFonts } from '@cantoo/pdf-lib'
import { expect, test, type Page } from '@playwright/test'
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
