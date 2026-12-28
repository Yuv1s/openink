import { readFileSync } from 'node:fs'
import { PDFDocument, PDFHexString, StandardFonts } from '@cantoo/pdf-lib'
import { expect, test as base, type Page } from '@playwright/test'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { openBackup, sealBackup } from '../../src/lib/backup/file'
import { pack, unpack } from '../../src/lib/backup/pack'
import { makeRequest } from '../../src/lib/request/base'
import { judgeRequest } from '../../src/lib/request/judge'
import type { Manifest, RequestField } from '../../src/lib/request/layer'
import { codeOf } from '../../src/lib/request/message'
import { addTurn } from '../../src/lib/request/turn'
import { createSelfSignedCertificate } from '../../src/lib/sign'

// Asking others to sign (BUILDPLAN §11), in the app as built: a request is made and sent by mouse, keyboard and touch,
// and what comes out is judged as whoever opens it does.

// Playwright's own contexts are private windows. WebKit stores things another way in those, so there it gets a normal one.
const test = base.extend({
  context: async ({ context, browserName, playwright, baseURL, viewport, hasTouch, isMobile, deviceScaleFactor }, give) => {
    if (browserName !== 'webkit') return give(context)
    const normal = await playwright.webkit.launchPersistentContext('', { baseURL, viewport, hasTouch, isMobile, deviceScaleFactor })
    await normal.addInitScript(() => localStorage.setItem('openink-welcomed', 'yes'))
    await give(normal)
    await normal.close()
  },
})

// Firefox says this of its own accord as a PDF opens. It names no file of ours, and everything still works.
const FIREFOX_SAYS = 'The execution of microtasks on this page was reordered to avoid unsafe execution.'

let problems: string[]
test.beforeEach(async ({ page }) => {
  problems = []
  page.on('pageerror', (error) => problems.push(error.message))
  page.on('console', (message) => {
    if (message.text().includes(FIREFOX_SAYS)) return
    if (message.type() === 'error' || message.type() === 'warning') problems.push(message.text())
  })
  page.on('request', (request) => {
    if (!/^(blob:)?http:\/\/localhost:5198\//.test(request.url())) problems.push(`a request to ${request.url()}`)
  })
  await page.addInitScript(() => Object.defineProperty(navigator.storage, 'persisted', { value: async () => true }))
})
test.afterEach(() => expect(problems).toEqual([]))

// WebKit keeps no Blobs there (D88).
test('a PDF opened in a private window is still there after a reload', async ({ browser }) => {
  const page = await browser.newPage()
  await open(page)
  await page.reload()
  await expect(page.locator('canvas[data-page="1"][data-drawn="worker"]')).toBeVisible()
  await page.close()
})

async function lease() {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const page = doc.addPage([612, 792])
  page.drawText('Lease', { x: 72, y: 700, size: 24, font })
  const field = doc.getForm().createTextField('Address')
  field.addToPage(page, { x: 72, y: 640, width: 200, height: 20 })
  field.setText('1 Main Street')
  // Shown another way than it is kept, as Acrobat does with amounts.
  const rent = doc.getForm().createTextField('Rent')
  rent.addToPage(page, { x: 72, y: 600, width: 200, height: 20 })
  rent.setText('$1,234.50')
  await doc.flush()
  doc.getForm().updateFieldAppearances(font)
  rent.acroField.setValue(PDFHexString.fromText('1234.5'))
  return Buffer.from(await doc.save({ updateFieldAppearances: false }))
}
async function open(page: Page) {
  await page.goto('/')
  await page.locator('input[type=file][accept*=pdf]').setInputFiles({ name: 'Lease.pdf', mimeType: 'application/pdf', buffer: await lease() })
  await expect(page.locator('canvas[data-page="1"][data-drawn="worker"]')).toBeVisible()
  await expect(button(page, 'Signature')).toBeEnabled()
}
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true })
const region = (page: Page) => page.getByRole('region', { name: 'Document' })
const tool = (page: Page, name: string) => page.getByRole('region', { name: 'Fields for others' }).getByRole('button', { name, exact: true })
const people = (page: Page) => page.getByRole('dialog', { name: 'Who needs to sign?' })
const person = (page: Page, at: number) => people(page).getByRole('listitem').nth(at - 1)
const sending = (page: Page) => page.getByRole('dialog', { name: 'Send for signing' })
const field = (page: Page, name: string | RegExp) => page.getByRole('button', { name })
async function saved(page: Page) {
  await page.waitForTimeout(350) // the app goes on saying "Saved" for the first 300 ms of a save
  await expect(page.getByText('Saved', { exact: true })).toBeAttached()
}

/** Asks these people, from a document where nobody is yet. */
async function ask(page: Page, ...names: [name: string, email: string][]) {
  await button(page, 'Ask others to sign').click()
  for (const [at, [name, email]] of names.entries()) {
    if (at) await button(page, 'Add person').click()
    await person(page, at + 1).getByLabel('Name').fill(name)
    await person(page, at + 1).getByLabel('Email').fill(email)
  }
  await button(page, 'Next: place fields').click()
  await expect(people(page)).toBeHidden()
}
/** Presses `save`, and reads the file as whoever opens it does. */
async function sent(page: Page, save = () => button(page, 'Save the PDF').click()) {
  const downloading = page.waitForEvent('download')
  await save()
  const download = await downloading
  const bytes = new Uint8Array(readFileSync(await download.path()))
  const judged = await judgeRequest(bytes)
  const code = await codeOf(bytes)
  await expect(page.getByText(`Check code ${code}`)).toBeVisible()
  return { name: download.suggestedFilename(), bytes, code, ...judged! }
}

test('two people are asked with the mouse, and the file says who signs what', async ({ page }) => {
  await open(page)
  await ask(page, ['Ann Lee', 'ann@example.com'], ['Bob', 'bob@example.com'])
  const paper = (await page.locator('canvas[data-page="1"]').boundingBox())!
  const [x, y] = [paper.x + paper.width / 3, paper.y + paper.height / 3]

  // A click on the tool, then on the page.
  await tool(page, 'Signature').click()
  await expect(page.getByText('Click or drag where the signature field goes')).toBeVisible()
  await page.mouse.click(x, y)
  await expect(field(page, 'Ann Lee · Signature field, page 1')).toBeVisible()

  // A tool dragged onto the page, for the other one.
  await page.getByLabel('Fields for', { exact: true }).selectOption('Bob')
  const from = (await tool(page, 'Initials').boundingBox())!
  await page.mouse.move(from.x + 10, from.y + 10)
  await page.mouse.down()
  await page.mouse.move(x + 100, y + 60, { steps: 5 })
  await page.mouse.move(x + 200, y + 60, { steps: 5 })
  await page.mouse.up()
  await expect(field(page, 'Bob · Initials field, page 1')).toBeVisible()

  // One drawn to size, and made optional.
  await tool(page, 'Text').click()
  await page.mouse.move(x, y + 100)
  await page.mouse.down()
  await page.mouse.move(x + 150, y + 140, { steps: 5 })
  await page.mouse.up()
  await expect(field(page, 'Bob · Text field, page 1')).toBeVisible()
  await page.getByRole('complementary', { name: 'Properties' }).getByLabel('Required').uncheck()
  await saved(page)

  // It is all kept.
  await page.reload()
  await expect(field(page, 'Bob · Text (optional) field, page 1')).toBeVisible()
  await button(page, 'Ask others to sign').click()
  await button(page, 'Send').click()
  await sending(page).getByLabel('Your name').fill('Zoe Ink')
  await sending(page).getByLabel('Your email').fill('zoe@example.com')
  await button(page, 'Make the PDF').click()
  await expect(page.getByRole('dialog', { name: 'Now send it to Ann Lee' })).toBeVisible()

  const { name, code, manifest, turns, bytes } = await sent(page)
  expect(name).toBe('Lease - to sign.pdf')
  expect(turns).toEqual([])
  expect(manifest).toMatchObject({
    title: 'Lease',
    sender: { name: 'Zoe Ink', email: 'zoe@example.com' },
    people: [
      { name: 'Ann Lee', email: 'ann@example.com' },
      { name: 'Bob', email: 'bob@example.com' },
    ],
  })
  const [ann, bob] = manifest.people.map(({ id }) => id)
  expect(manifest.fields.map(({ personId, type, required }) => [personId, type, required]).toSorted()).toEqual([[ann, 'signature', true], [bob, 'initials', true], [bob, 'text', false]].toSorted())
  // The document's own form is gone. What it said is on the page.
  const form = (await PDFDocument.load(bytes, { updateMetadata: false })).getForm()
  expect(form.getFields().every((one) => one.getName().startsWith('openink_'))).toBe(true)
  const { items } = await (await (await getDocument({ data: bytes.slice(), verbosity: 0 }).promise).getPage(1)).getTextContent()
  const words = items.map((item) => ('str' in item ? item.str : '')).join(' ')
  expect(words).toContain('1 Main Street')
  expect(words).toContain('$1,234.50')

  const draft = new URL((await page.getByRole('link', { name: 'Write the email' }).getAttribute('href'))!)
  expect(draft.pathname).toBe('ann@example.com')
  expect(draft.searchParams.get('subject')).toBe('Please sign: Lease')
  expect(draft.searchParams.get('body')).toContain(code)
  expect(draft.searchParams.get('body')).toContain('http://localhost:5198/')
})

test('a request is made with only the keyboard', async ({ page }) => {
  await open(page)
  const press = async (...keys: string[]) => {
    for (const key of keys) await page.keyboard.press(key)
  }
  await button(page, 'Ask others to sign').focus()
  await press('Enter')
  await expect(person(page, 1).getByLabel('Name')).toBeFocused()
  await page.keyboard.type('Ann Lee')
  await press('Enter')
  await expect(people(page)).toBeHidden()
  await expect(region(page)).toBeFocused()

  // A letter puts its field in the middle, and the next one under it, as none may overlap.
  await press('s', 'd', 'v')
  await expect(field(page, 'Ann Lee · Signature field, page 1')).toBeVisible()
  await expect(field(page, 'Ann Lee · Checkbox (optional) field, page 1')).toBeVisible()
  await press('w') // whiteout is no field
  await expect(page.locator('[data-ask]')).toHaveCount(3)
  await saved(page)

  await button(page, 'Send').focus()
  await press('Enter')
  await sending(page).getByLabel('Your name').focus()
  await page.keyboard.type('Zoe Ink')
  await press('Enter')
  await expect(page.getByRole('heading', { name: 'Now send it to Ann Lee' })).toBeFocused()
  await press('Tab')
  await expect(button(page, 'Save the PDF')).toBeFocused()
  const { manifest } = await sent(page, () => press('Enter'))
  expect(manifest.fields.map(({ type }) => type)).toEqual(['signature', 'date', 'checkbox'])
  await expect(page.getByRole('link', { name: 'Write the email' })).toHaveAttribute('href', /^mailto:\?subject=/) // no address was given
  await press('Escape')
  await expect(button(page, 'Send')).toBeFocused()
})

test('what is in the way is said, and removing a person takes their fields along, in one step to undo', async ({ page }) => {
  await open(page)
  await button(page, 'Ask others to sign').click()
  await button(page, 'Next: place fields').click()
  await expect(page.getByText('Enter their name.')).toBeVisible()
  await person(page, 1).getByLabel('Name').fill('Ann')
  await person(page, 1).getByLabel('Email').fill('ann@example.com, bob@example.com')
  await button(page, 'Next: place fields').click()
  await expect(page.getByText('Enter an email like name@example.com.')).toBeVisible()
  await person(page, 1).getByLabel('Email').fill('')
  await button(page, 'Add person').click()
  await person(page, 2).getByLabel('Name').fill('Bob')
  await button(page, 'Next: place fields').click()

  await tool(page, 'Signature').click()
  await page.keyboard.press('Enter')
  await saved(page)
  await button(page, 'Send').click()
  await sending(page).getByLabel('Your name').fill('Zoe')
  await button(page, 'Make the PDF').click()
  await expect(page.getByText('Bob has nothing to fill in yet.')).toBeVisible()
  await button(page, 'Cancel').click()

  // Somebody whose name was cleared isn't quietly taken off, with their fields.
  await button(page, 'People').click()
  await person(page, 1).getByLabel('Name').fill('')
  await button(page, 'Next: place fields').click()
  await expect(page.getByText('Enter their name.')).toBeVisible()
  await person(page, 1).getByLabel('Name').fill('Ann')

  // Bob goes first, then Ann goes.
  await button(page, 'Move Bob up').click()
  await expect(person(page, 1).getByLabel('Name')).toHaveValue('Bob')
  await button(page, 'Remove Ann').click()
  await button(page, 'Next: place fields').click()
  await expect(page.locator('[data-ask]')).toHaveCount(0)
  await button(page, 'Undo').click()
  await expect(field(page, 'Ann · Signature field, page 1')).toBeVisible()
  await button(page, 'Redo').click()
  await expect(page.locator('[data-ask]')).toHaveCount(0)
  await expect(page.getByLabel('Fields for', { exact: true }).locator('option')).toHaveText(['Bob'])
  await button(page, 'Undo').click()

  // A field in hand for somebody who is taken off the list isn't placed for nobody.
  await tool(page, 'Name').click()
  await expect(page.getByText(/^Click or drag where/)).toBeVisible()
  await page.keyboard.press('Control+y')
  await expect(page.getByLabel('Fields for', { exact: true }).locator('option')).toHaveText(['Bob'])
  await expect(page.getByText(/^Click or drag where/)).toBeHidden()
  await page.keyboard.press('Enter')
  await region(page).click({ position: { x: 200, y: 300 } })
  await expect(page.locator('[data-ask]')).toHaveCount(0)
  await button(page, 'Undo').click()
  await expect(field(page, 'Ann · Signature field, page 1')).toBeVisible()
  await expect(page.getByLabel('Fields for', { exact: true }).locator('option')).toHaveText(['Ann', 'Bob'])

  // Two in one place are pointed out, and chosen to be moved.
  await field(page, 'Ann · Signature field, page 1').click()
  await page.keyboard.press('Control+d')
  await page.getByLabel('Fields for', { exact: true }).selectOption('Bob')
  await region(page).focus()
  await page.keyboard.press('i')
  await saved(page)
  await button(page, 'Send').click()
  await button(page, 'Make the PDF').click()
  await expect(page.getByText('Two fields are on top of each other.')).toBeVisible()
  await button(page, 'Cancel').click()
  await expect(page.locator('[data-selected]')).toHaveCount(2)

  // Finish makes the person's own copy, without them.
  await button(page, 'Done').click()
  await button(page, 'Finish').click()
  await expect(page.getByText("The fields you placed for others aren't in this copy.")).toBeVisible()
  await expect(page.getByText('Nothing of yours is on this document yet.')).toBeVisible()
  await page.keyboard.press('Escape')

  // What whiteout is not is said before it leaves.
  await region(page).focus()
  await page.keyboard.press('w')
  await page.keyboard.press('Enter')
  await saved(page)
  await button(page, 'Ask others to sign').click()
  await button(page, 'Send').click()
  await expect(page.getByText("Whiteout only covers what's under it.")).toBeVisible()
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })

  test('a request is made by touch, and shared', async ({ page }) => {
    await page.addInitScript(() => {
      Object.assign(navigator, {
        canShare: ({ files }: ShareData) => files?.[0]?.type === 'application/pdf',
        share: async ({ files, title, text }: ShareData) => void Object.assign(window, { shared: { name: files![0].name, title, text } }),
      })
    })
    await open(page)
    await button(page, 'Ask others to sign').tap()
    await person(page, 1).getByLabel('Name').fill('Ann Lee')
    await button(page, 'Next: place fields').tap()
    await tool(page, 'Signature').tap()
    await expect(page.getByText('Tap where the signature field goes.')).toBeVisible()
    await page.touchscreen.tap(180, 300)
    await expect(field(page, 'Ann Lee · Signature field, page 1')).toBeVisible()
    await saved(page)
    await button(page, 'Send').tap()
    await sending(page).getByLabel('Your name').fill('Zoe Ink')
    await button(page, 'Make the PDF').tap()
    await button(page, 'Share the PDF…').tap()
    const shared = () => page.evaluate(() => (window as unknown as { shared?: { name: string; title: string; text: string } }).shared)
    await expect.poll(shared).toMatchObject({ name: 'Lease - to sign.pdf', title: 'Please sign: Lease' })
    const { code, manifest } = await sent(page, () => button(page, 'Save the PDF').tap())
    expect((await shared())!.text).toContain(code)
    expect(manifest.fields).toHaveLength(1)
    // Nothing is wider than the screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
  })
})

// Signing what somebody else asked for.

const BOX: RequestField['rect'] = [72, 500, 252, 540]
const lower = (by: number, [x0, y0, x1, y1] = BOX): RequestField['rect'] => [x0, y0 - by, x1, y1 - by]
const asked = (fields: Partial<RequestField>[], people = ['Bob', 'Cid Ray']): Manifest => ({
  version: 1,
  id: '0123456789abcdef0123456789abcdef',
  title: 'Lease',
  createdAt: '2026-12-28T01:02:03.000Z',
  sender: { name: 'Zoe Ink', email: 'zoe@example.com' },
  people: people.map((name, at) => ({ id: `p${at + 1}`, name, email: `${name.split(' ')[0].toLowerCase()}@example.com` })),
  fields: fields.map((field, at) => ({ id: `f${at + 1}`, personId: 'p1', type: 'signature', page: 0, rect: lower(at * 60), rotation: 0, required: true, ...field })),
})
const FOR_BOB: Partial<RequestField>[] = [{}, { type: 'initials' }, { type: 'date' }]
const FOR_CID: Partial<RequestField> = { personId: 'p2', type: 'signature', rect: [320, 500, 500, 540] }
const intro = (page: Page, name: string) => page.getByRole('dialog', { name: `This is ${name}'s turn. Continue as ${name}?` })
const mine = (page: Page, name: string | RegExp) => page.getByRole('group', { name: 'Form' }).getByRole('button', { name })
const pad = (page: Page) => page.getByRole('dialog').filter({ has: page.getByRole('img', { name: 'Signature pad' }) })

async function receive(page: Page, bytes: Uint8Array) {
  await page.goto('/')
  await page.locator('input[type=file][accept*=pdf]').setInputFiles({ name: 'Lease - to sign.pdf', mimeType: 'application/pdf', buffer: Buffer.from(bytes) })
  await expect(page.locator('canvas[data-page="1"][data-drawn="worker"]')).toBeVisible()
}
async function scribble(page: Page) {
  const canvas = pad(page).getByRole('img', { name: 'Signature pad' })
  await canvas.hover() // waits until the dialog has stopped moving
  const box = (await canvas.boundingBox())!
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.6)
  await page.mouse.down()
  for (const [x, y] of [[0.35, 0.2], [0.5, 0.8], [0.8, 0.4]]) await page.mouse.move(box.x + x * box.width, box.y + y * box.height, { steps: 8 })
  await page.mouse.up()
}
const use = (page: Page) => pad(page).getByRole('button', { name: /^Use / })

test('a request is signed by one person, sent on, signed by the next and sent back', async ({ page }) => {
  const made = new Uint8Array(await makeRequest(await lease(), asked([...FOR_BOB, FOR_CID])))
  const code = await codeOf(made)
  await receive(page, made)

  // Whose turn it is, who the file says sent it, and the code.
  await expect(intro(page, 'Bob')).toContainText('Zoe Ink (zoe@example.com)')
  await expect(intro(page, 'Bob')).toContainText(code)
  await button(page, 'Just look').click()
  await expect(page.getByText('Cid Ray · Signature')).toBeVisible()
  await expect(page.getByText('Bob · Signature')).toBeVisible()
  await button(page, 'Continue as Bob').click()
  await expect(page.getByText('Bob · Signature')).toBeHidden()
  await expect(page.getByText('Cid Ray · Signature')).toBeVisible() // a box, not something to press
  await expect(mine(page, /./)).toHaveCount(3)
  await expect(page.getByText('2 fields left')).toBeVisible() // the date is there

  await button(page, 'Next field').click()
  await scribble(page)
  await use(page).click()
  await expect(mine(page, 'Signature, page 1: Bob')).toBeVisible()
  await button(page, 'Next field').click()
  await scribble(page)
  await use(page).click()
  await expect(page.getByText('Every field you need is filled in.')).toBeVisible()
  await button(page, 'Finish').click()
  const finish = page.getByRole('dialog', { name: 'Finish signing' })
  await expect(finish).toContainText('By finishing, you agree this is your legal electronic signature.')
  await expect(finish.getByLabel('Full name')).toHaveValue('Bob')
  await finish.getByRole('button', { name: 'Finish' }).click()
  await expect(page.getByRole('dialog', { name: 'Now send it to Cid Ray' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Write the email' })).toHaveAttribute('href', /^mailto:cid@example\.com\?subject=Please%20sign/)
  const bobs = await signed(page, () => button(page, 'Save the PDF').click())
  expect(bobs.name).toBe('Lease - to sign.pdf')
  expect(bobs.turns).toMatchObject([{ personId: 'p1', consent: 'By finishing, you agree this is your legal electronic signature.', filled: { f1: 'Bob', f2: 'B' } }])
  expect(await codeOf(bobs.bytes.slice(0, bobs.sent))).toBe(code)

  // It is kept, and says that it goes on from here.
  await button(page, 'Done').click()
  await expect(page.getByText('Waiting for Cid Ray.')).toBeVisible()
  await page.reload()
  await expect(page.getByText('Waiting for Cid Ray.')).toBeVisible()
  await button(page, 'Remind Cid Ray').click()
  await expect(page.getByRole('dialog', { name: 'Remind Cid Ray' })).toContainText(code)
  await expect(page.getByRole('link', { name: 'Write the email' })).toHaveAttribute('href', /^mailto:cid@example\.com\?subject=Reminder/)
  await button(page, 'Done').click()

  // The next one, here on the same device, which has a certificate with another name.
  await receive(page, bobs.bytes)
  await button(page, 'Continue as Cid Ray').click()
  await expect(mine(page, /./)).toHaveCount(1)
  await mine(page, 'Signature, page 1').click()
  await page.getByRole('dialog').getByRole('button', { name: /New|another/i }).first().click()
  await scribble(page)
  await use(page).click()
  await button(page, 'Finish').click()
  await expect(finish).toContainText('Your digital signature will say “Bob”, not “Cid Ray”.')
  await finish.getByRole('button', { name: 'Finish' }).click()
  await expect(page.getByRole('dialog', { name: 'Now send it back to Zoe Ink' })).toBeVisible()
  const all = await signed(page, () => button(page, 'Save the PDF').click())
  expect(all.name).toBe('Lease - signed.pdf')
  expect(all.turns.map(({ personId }) => personId)).toEqual(['p1', 'p2'])
  expect(Buffer.from(all.bytes.subarray(0, bobs.bytes.length)).equals(Buffer.from(bobs.bytes))).toBe(true)

  // Whoever asked opens it, where it wasn't signed.
  await button(page, 'Done').click()
  await page.goto('/#/')
  await removeAll(page)
  await receive(page, all.bytes)
  await expect(page.getByText('Everyone has signed.')).toBeVisible()
  expect((await signed(page, () => button(page, 'Save the PDF').click())).bytes).toEqual(all.bytes)
})

/** Presses `save`, and judges the file. */
async function signed(page: Page, save: () => Promise<void>) {
  const downloading = page.waitForEvent('download')
  await save()
  const download = await downloading
  const bytes = new Uint8Array(readFileSync(await download.path()))
  return { name: download.suggestedFilename(), bytes, ...(await judgeRequest(bytes))! }
}

test('what is typed has to fit, a box is ticked by the person, and only with the keyboard', async ({ page }) => {
  await receive(page, await makeRequest(await lease(), asked([{ type: 'text' }, { type: 'checkbox', rect: [72, 440, 90, 458] }, { type: 'name' }, { type: 'text', required: false }], ['Bob'])))
  await expect(intro(page, 'Bob')).toBeVisible()
  await button(page, 'Continue').press('Enter')
  await expect(page.getByText('2 fields left')).toBeVisible()
  await button(page, 'Next field').press('Enter')
  const write = page.getByRole('dialog', { name: 'Your text' })
  await write.getByLabel('Text').fill('far too long for it '.repeat(60))
  await write.getByRole('button', { name: 'Done' }).press('Enter')
  await expect(write.getByRole('alert')).toHaveText("That's too long for the box on the page. Make it shorter.")
  await write.getByLabel('Text').fill('Unit 4 – 署名')
  await write.getByRole('button', { name: 'Done' }).press('Enter')
  await expect(mine(page, 'Text, page 1: Unit 4 – 署名')).toBeVisible()

  // "Next field" goes to the box and leaves the ticking to the person.
  await button(page, 'Next field').press('Enter')
  const box = page.getByRole('checkbox', { name: 'Checkbox, page 1' })
  await expect(box).toBeFocused()
  await expect(box).not.toBeChecked()
  await page.keyboard.press('Space')
  await expect(box).toBeChecked()
  await button(page, 'Finish').press('Enter')
  const finish = page.getByRole('dialog', { name: 'Finish signing' }).getByRole('button', { name: 'Finish' })
  await expect(finish).toBeEnabled() // once it knows whether there is a certificate
  await finish.press('Enter')
  const { turns } = await signed(page, () => button(page, 'Save the PDF').press('Enter'))
  expect(turns[0].filled).toEqual({ f1: 'Unit 4 – 署名', f2: true, f3: 'Bob' })
})

test('a person declines by email, and the file stays as it is', async ({ page }) => {
  await receive(page, await makeRequest(await lease(), asked([{}], ['Bob'])))
  await button(page, 'Just look').click()
  await button(page, 'Decline').click()
  await page.getByLabel('Reason (optional)').fill('The rent is wrong.')
  const href = (await page.getByRole('link', { name: 'Write the email' }).getAttribute('href'))!
  const draft = new URL(href)
  expect(draft.pathname).toBe('zoe@example.com')
  expect(draft.searchParams.get('body')).toContain("I won't sign “Lease”.\r\n\r\nWhy: The rent is wrong.")
  await button(page, 'Close').click()
  await expect(page.getByText("It's Bob's turn.")).toBeVisible()

  // One letter can take many in a link, and Windows opens no draft from a long one.
  await receive(page, await makeRequest(await lease(), { ...asked([{}], ['Bob']), id: 'f'.repeat(32), title: '契'.repeat(60) }))
  await button(page, 'Just look').click()
  await button(page, 'Decline').click()
  const [reason, write] = [page.getByLabel('Reason (optional)'), page.getByRole('link', { name: 'Write the email' })]
  await reason.fill('契'.repeat(200))
  await expect(page.getByText('This is too long to open as an email.')).toBeVisible()
  await expect(write).toHaveCount(0)
  await reason.fill('契'.repeat(20))
  await expect(write).toBeVisible()
})

test('a request that was changed opens as any PDF does, and says so', async ({ page }) => {
  const made = await makeRequest(await lease(), asked([{}], ['Bob']))
  const changed = await PDFDocument.load(made, { updateMetadata: false })
  changed.getPage(0).drawText('and a pony', { x: 72, y: 100 })
  for (const useObjectStreams of [false, true]) {
    await receive(page, await changed.save({ useObjectStreams, updateFieldAppearances: false }))
    await expect(button(page, 'Signature')).toBeEnabled()
    await expect(page.getByText('This PDF asked people to sign, but it has changed since')).toBeVisible()
  }
})

test('a request that a later save took out is said to have been there', async ({ page }) => {
  const made = Buffer.from(await makeRequest(await lease(), asked([{}], ['Bob'])))
  const all = made.toString('latin1')
  const [, num, catalog] = /(\d+) 0 obj\s*(<<(?:(?!endobj)[^])*?\/OpenInkRequest (?:(?!endobj)[^])*?>>)\s*endobj/.exec(all)!
  const from = made.length + 1
  const object = `${num} 0 obj\n${catalog.replace(/\/OpenInkRequest \d+ 0 R/, '')}\nendobj\n`
  const [size, before] = [Math.max(...[...all.matchAll(/^(\d+) 0 obj/gm)].map((one) => Number(one[1]))) + 1, /startxref\s+(\d+)/.exec(all)![1]]
  const index = `xref\n${num} 1\n${String(from).padStart(10, '0')} 00000 n \ntrailer\n<< /Size ${size} /Root ${num} 0 R /Prev ${before} >>\nstartxref\n${from + object.length}\n%%EOF\n`
  await receive(page, Buffer.concat([made, Buffer.from(`\n${object}${index}`, 'latin1')]))
  await expect(page.getByText('This PDF asked people to sign, but it has changed since')).toBeVisible()
})

test('a check that could not be finished says nothing of the file', async ({ page }) => {
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (this: Worker, job: object, ...rest: []) {
      if (!('judge' in job) || !sessionStorage.getItem('fail')) return post.call(this, job, ...rest)
      this.dispatchEvent(new MessageEvent('message', { data: { failed: 'unfinished' } }))
    }
  })
  const buffer = Buffer.from(await makeRequest(await lease(), asked([{ type: 'checkbox', rect: [72, 440, 90, 458] }], ['Bob'])))
  await page.goto('/')
  const failing = (on: boolean) => page.evaluate((on) => sessionStorage.setItem('fail', on ? 'yes' : ''), on)
  await failing(true)
  await page.locator('input[type=file][accept*=pdf]').setInputFiles({ name: 'Lease.pdf', mimeType: 'application/pdf', buffer })
  await expect(page.getByRole('alert')).toHaveText("This PDF asks people to sign, and OpenInk couldn't check it just now. Go back to Home and open it again.")
  await button(page, 'Open it as a PDF').click()
  await expect(page.getByText("OpenInk couldn't check it, so nobody can sign it that way here")).toBeVisible()
  await expect(button(page, 'Signature')).toBeEnabled()
  await expect(page.getByText('it has changed since')).toHaveCount(0)

  // Once it is signed here, the PDF from before that isn't offered: finishing it would replace the signed one.
  await failing(false)
  await page.reload()
  await button(page, 'Continue').click()
  await page.getByRole('checkbox', { name: 'Checkbox, page 1' }).click()
  await button(page, 'Finish').click()
  await page.getByRole('dialog', { name: 'Finish signing' }).getByRole('button', { name: 'Finish' }).click()
  await button(page, 'Done').click()
  await expect(page.getByText('Everyone has signed.')).toBeVisible()
  await failing(true)
  await page.reload()
  await expect(page.getByRole('alert')).toContainText("OpenInk couldn't check the signed copy of this PDF.")
  await expect(button(page, 'Open it as a PDF')).toHaveCount(0)
  await failing(false)
  await page.reload()
  await expect(page.getByText('Everyone has signed.')).toBeVisible()

  // The same file again while it can't be checked is a document of its own, which isn't said to be signed separately.
  await failing(true)
  await page.goto('/#/')
  await page.locator('input[type=file][accept*=pdf]').setInputFiles({ name: 'Again.pdf', mimeType: 'application/pdf', buffer })
  await expect(page.getByRole('alert')).toContainText("OpenInk couldn't check it just now")
  await failing(false)
  await page.reload()
  await expect(page.getByRole('alert')).toContainText('You already have this PDF here as another document.')
})

test('a signed PDF there is no room for is asked to be saved before leaving', async ({ page }) => {
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...record) {
      if ('full' in window && this.name === 'documents') throw new DOMException('No room', 'QuotaExceededError')
      return put.apply(this, record)
    }
  })
  await receive(page, await makeRequest(await lease(), asked([{ type: 'checkbox', rect: [72, 440, 90, 458] }], ['Bob'])))
  await button(page, 'Continue').click()
  await page.getByRole('group', { name: 'Form' }).getByRole('checkbox').click()
  await button(page, 'Finish').click()
  const finish = page.getByRole('dialog', { name: 'Finish signing' }).getByRole('button', { name: 'Finish' })
  await expect(finish).toBeEnabled()
  const asksToStay = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })))
  expect(await asksToStay()).toBe(false)
  await page.evaluate(() => Object.assign(window, { full: true }))
  await finish.click()
  await expect(page.getByText("There wasn't room to save your signed PDF")).toBeVisible()
  expect(await asksToStay()).toBe(true)
  await button(page, 'Done').click()

  // It says so for as long as the page is open, and lets go once there is a file.
  await expect(page.getByText('Everyone has signed. There was no room to keep it here, so save the PDF.')).toBeVisible()
  await button(page, 'Send it back').click()
  await expect(page.getByText("There wasn't room to save your signed PDF")).toBeVisible()
  expect(await asksToStay()).toBe(true)
  expect((await signed(page, () => button(page, 'Save the PDF').click())).turns).toHaveLength(1)
  expect(await asksToStay()).toBe(false)
})

test.describe('on a phone, signing', () => {
  test.use({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })

  test('three fields take at most 12 taps besides drawing', async ({ page }) => {
    await receive(page, await makeRequest(await lease(), asked([{}, { type: 'initials' }, { type: 'signature' }], ['Bob'])))
    let taps = 0
    const tap = async (target: ReturnType<typeof button>) => {
      taps += 1
      await target.tap()
    }
    await tap(button(page, 'Continue'))
    for (const left of ['3 fields left', '2 fields left']) {
      await expect(page.getByText(left)).toBeVisible()
      await tap(button(page, 'Next field'))
      await scribble(page)
      await tap(use(page))
    }
    await expect(page.getByText('1 field left')).toBeVisible()
    await tap(button(page, 'Next field')) // the signature made for the first one goes in here too
    await expect(mine(page, 'Signature, page 1: Bob')).toHaveCount(2)
    await tap(button(page, 'Finish'))
    await tap(page.getByRole('dialog', { name: 'Finish signing' }).getByRole('button', { name: 'Finish' }))
    await expect(page.getByRole('dialog', { name: 'Now send it back to Zoe Ink' })).toBeVisible()
    expect(taps).toBeLessThanOrEqual(12)
    expect((await signed(page, () => button(page, 'Save the PDF').tap())).turns).toHaveLength(1)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
  })
})

// Following a request that goes from one to the next and comes back.

const TICKS: Partial<RequestField>[] = ['p1', 'p2'].map((personId, at) => ({ personId, type: 'checkbox', rect: [72, 440 - at * 40, 90, 458 - at * 40] }))
/** The file after this person, 1 or 2, ticked their boxes, with a certificate in this name. */
async function ticked(file: Uint8Array, request: Manifest, who: 1 | 2, name = request.people[who - 1].name) {
  const { id: personId, email } = request.people[who - 1]
  const { keyPair, certificate } = await createSelfSignedCertificate({ name, email, keyType: 'p-256' })
  const filled = request.fields.filter((field) => field.personId === personId).map(({ id }) => ({ id, on: true }))
  return addTurn(file, request, { personId, at: new Date(`2026-12-28T0${who}:02:03Z`), consent: 'I agree.', filled }, keyPair.privateKey, [certificate])
}
const cards = (page: Page) => page.getByRole('region', { name: 'Recent' }).getByRole('listitem')
/** Deletes the one document there is. */
async function removeAll(page: Page) {
  await cards(page).getByRole('button', { name: /^Delete/ }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
  await expect(page.getByRole('alertdialog')).toBeHidden() // Home can't be read behind it
  await expect(cards(page)).toHaveCount(0)
}
const give = (page: Page, name: string, bytes: Uint8Array) =>
  page.locator('input[type=file][accept*=pdf]').setInputFiles({ name, mimeType: 'application/pdf', buffer: Buffer.from(bytes) })

test('what was sent is on Home, and goes on there as it comes back', async ({ page }) => {
  await open(page)
  await ask(page, ['Ann Lee', 'ann@example.com'], ['Bob', 'bob@example.com'])
  for (const name of ['Ann Lee', 'Bob']) {
    await page.getByLabel('Fields for', { exact: true }).selectOption(name)
    await tool(page, 'Checkbox').click()
    const paper = (await page.locator('canvas[data-page="1"]').boundingBox())!
    await page.mouse.click(paper.x + paper.width / 2, paper.y + paper.height / (name === 'Bob' ? 2 : 3))
    await expect(field(page, new RegExp(`^${name} · Checkbox`))).toBeVisible()
  }
  await saved(page)
  await button(page, 'Send').click()
  await sending(page).getByLabel('Your name').fill('Zoe Ink')
  await sending(page).getByLabel('Your email').fill('zoe@example.com')
  await button(page, 'Make the PDF').click()
  const { bytes, manifest } = await sent(page)
  await sent(page) // twice is still one
  await button(page, 'Done').click()

  await page.goto('/#/')
  await expect(cards(page)).toHaveCount(2) // the draft, and what was sent
  await expect(cards(page).first()).toContainText('Waiting for Ann Lee · 0 of 2 signed')
  await expect(cards(page).last()).toContainText('Draft')

  // It comes back after each of them, and the older ones and the same one change nothing.
  const one = await ticked(bytes, manifest, 1)
  const two = await ticked(one, manifest, 2)
  for (const [file, says] of [[one, "Bob's turn · 1 of 2 signed"], [two, '2 of 2 signed'], [two, '2 of 2 signed'], [bytes, '2 of 2 signed']] as const) {
    await page.goto('/#/')
    await give(page, 'back.pdf', file)
    await expect(page.locator('canvas[data-page="1"][data-drawn="worker"]')).toBeVisible()
    await expect(page.getByText('The PDF you opened is an older copy.')).toHaveCount(file === bytes ? 1 : 0)
    await page.goto('/#/')
    await expect(cards(page)).toHaveCount(2)
    await expect(cards(page).filter({ hasText: 'signed' })).toContainText(says)
  }
  const downloading = page.waitForEvent('download')
  await cards(page).filter({ hasText: 'signed' }).getByRole('button', { name: /Download signed copy/ }).click()
  expect(new Uint8Array(readFileSync(await (await downloading).path()))).toEqual(two)
})

test('a file that grew another way is a second copy, also when two tabs take one each at once', async ({ page, context }) => {
  // The digest is taken after a tab looked at what is here and before it writes, so there each waits for the other.
  await context.addInitScript(() => {
    const digest = SubtleCrypto.prototype.digest
    SubtleCrypto.prototype.digest = async function (...of) {
      if (sessionStorage.getItem('waits')) {
        localStorage.setItem(sessionStorage.getItem('waits')!, 'here')
        while (!(localStorage.getItem('first') && localStorage.getItem('second'))) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      return digest.apply(this, of)
    }
  })
  const request = asked(TICKS)
  const made = new Uint8Array(await makeRequest(await lease(), request))
  await receive(page, made)
  const other = await context.newPage()
  await Promise.all([page, other].map((tab) => tab.goto('/#/')))
  await page.evaluate(() => sessionStorage.setItem('waits', 'first'))
  await other.evaluate(() => sessionStorage.setItem('waits', 'second'))
  const files = [await ticked(made, request, 1), await ticked(made, request, 1)]
  await Promise.all([give(page, 'first.pdf', files[0]), give(other, 'second.pdf', files[1])])
  const refused = (tab: Page) => tab.getByRole('alert').filter({ hasText: 'is another copy of a PDF you already have here, signed separately' })
  await expect.poll(async () => (await refused(page).count()) + (await refused(other).count())).toBe(1)
  const lost = (await refused(page).count()) ? page : other
  await expect(refused(lost)).toContainText(lost === page ? '“first.pdf”' : '“second.pdf”')

  // The one that was kept is the other, whole.
  await lost.reload()
  await expect(cards(lost)).toHaveCount(1)
  await expect(cards(lost)).toContainText("Cid Ray's turn · 1 of 2 signed")
  const downloading = lost.waitForEvent('download')
  await cards(lost).getByRole('button', { name: /Download signed copy/ }).click()
  expect(new Uint8Array(readFileSync(await (await downloading).path()))).toEqual(files[lost === page ? 1 : 0])
})

for (const [another, says] of [
  [false, 'goes with a newer file that another tab has'],
  [true, "never takes another copy's place"],
] as const) test(`a turn there was no room for ${says}`, async ({ page, context }) => {
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...record) {
      if ('full' in window && this.name === 'documents') throw new DOMException('No room', 'QuotaExceededError')
      return put.apply(this, record)
    }
  })
  const request = asked(TICKS)
  const made = new Uint8Array(await makeRequest(await lease(), request))
  await receive(page, made)
  await button(page, 'Continue').click()
  await page.getByRole('checkbox', { name: 'Checkbox, page 1' }).click()
  await button(page, 'Finish').click()
  await page.evaluate(() => Object.assign(window, { full: true }))
  await page.getByRole('dialog', { name: 'Finish signing' }).getByRole('button', { name: 'Finish' }).click()
  await expect(page.getByText("There wasn't room to save your signed PDF")).toBeVisible()
  await button(page, 'Done').click()

  const home = () => page.evaluate(() => (location.hash = '#/'))
  const elsewhere = async (newer: Uint8Array) => {
    const other = await context.newPage()
    await other.goto('/#/')
    await give(other, 'newer.pdf', newer)
    await expect(other.locator('canvas[data-page="1"][data-drawn="worker"]')).toBeVisible()
    return newer
  }
  await home()
  let newer: Uint8Array | undefined
  if (another) {
    newer = await elsewhere(await ticked(await ticked(made, request, 1), request, 2))
    // Opened again, it can be sent on, and nobody signs a copy that can't be kept.
    await cards(page).getByRole('link').first().click()
    await expect(page.getByText('OpenInk kept another copy of it instead')).toBeVisible()
    await expect(button(page, 'Send it on')).toBeVisible()
    await expect(button(page, /^Continue as/)).toHaveCount(0)
    await home()
  }

  // Home downloads what was signed, not the file from before.
  const download = async () => {
    const downloading = page.waitForEvent('download')
    await cards(page).getByRole('button', { name: /^Download/ }).click()
    const file = await downloading
    return { name: file.suggestedFilename(), bytes: new Uint8Array(readFileSync(await file.path())) }
  }
  const { name, bytes: mine } = await download()
  expect(name).toBe('Lease - to sign - signed.pdf')
  expect((await judgeRequest(mine))!.turns).toHaveLength(1)

  newer ??= await elsewhere(await ticked(mine, request, 2))
  await page.evaluate(() => Reflect.deleteProperty(window, 'full'))
  await give(page, 'mine.pdf', mine)
  await expect(page.getByText(another ? 'is another copy of a PDF you already have here, signed separately' : 'The PDF you opened is an older copy.')).toBeVisible()
  await page.goto('/#/')
  await page.reload()
  await expect(cards(page)).toContainText('2 of 2 signed')
  expect((await download()).bytes).toEqual(newer)
})

test('two tabs that sign the same turn keep one', async ({ page, context }) => {
  await receive(page, await makeRequest(await lease(), asked([TICKS[0]], ['Bob'])))
  const other = await context.newPage()
  await other.goto(page.url())
  for (const tab of [page, other]) {
    await button(tab, 'Continue').click()
    await tab.getByRole('checkbox', { name: 'Checkbox, page 1' }).click()
    await button(tab, 'Finish').click()
  }
  const finish = (tab: Page) => tab.getByRole('dialog', { name: 'Finish signing' }).getByRole('button', { name: 'Finish' })
  await finish(page).click()
  await expect(page.getByRole('dialog', { name: 'Now send it back to Zoe Ink' })).toBeVisible()
  await finish(other).click()
  await expect(other.getByRole('dialog')).toContainText('This document changed in another tab.')
})

for (const [how, first] of [['no longer checks out', true], ['is no longer a request', false]] as const) test(`a turn that ${how} is never opened as the PDF from before it`, async ({ page }) => {
  const request = asked(TICKS)
  const made = await makeRequest(await lease(), request)
  await receive(page, await ticked(made, request, 1))
  // As a failing disk would leave it.
  await page.evaluate(
    (first) =>
      new Promise<void>((resolve, reject) => {
        const opening = indexedDB.open('openink')
        opening.onsuccess = () => {
          const tx = opening.result.transaction('files', 'readwrite')
          const kept = tx.objectStore('files').openCursor(IDBKeyRange.bound(['request'], ['request', []]))
          kept.onsuccess = () => {
            const { bytes, type } = kept.result!.value
            kept.result!.update({ bytes: new Uint8Array([...(first ? bytes : []), ...new TextEncoder().encode('more')]), type })
          }
          tx.oncomplete = () => (opening.result.close(), resolve())
          tx.onerror = () => reject(tx.error)
        }
      }),
    first,
  )
  await page.reload()
  await expect(page.getByRole('alert')).toContainText("OpenInk couldn't check the signed copy of this PDF.")
  await expect(button(page, 'Open it as a PDF')).toHaveCount(0)
})

test('Verify says who signed, whom their certificate names, and gives the PDF as each signed it', async ({ page }) => {
  const request = asked(TICKS)
  const made = new Uint8Array(await makeRequest(await lease(), request))
  const one = await ticked(made, request, 1, 'Mallory')
  const two = await ticked(one, request, 2)
  await page.goto('/#/verify')
  const check = (bytes: Uint8Array) => page.locator('input[type=file]').setInputFiles({ name: 'Lease.pdf', mimeType: 'application/pdf', buffer: Buffer.from(bytes) })
  await check(two)
  await expect(page.getByRole('heading', { name: '2 of 2 signed', exact: true })).toBeVisible()
  const bob = page.getByRole('listitem').filter({ hasText: 'bob@example.com' }).first()
  await expect(bob).toContainText('by their own clock. Their certificate says “Mallory” (bob@example.com).')
  await expect(page.getByRole('heading', { name: 'Valid, then signed by others' })).toBeVisible()
  const downloading = page.waitForEvent('download')
  await button(page, 'Save as signed by Bob').click()
  const download = await downloading
  expect(download.suggestedFilename()).toBe('Lease - as Bob signed it.pdf')
  expect(new Uint8Array(readFileSync(await download.path()))).toEqual(one)

  await check(made)
  await expect(page.getByRole('heading', { name: '0 of 2 signed', exact: true })).toBeVisible()
  await expect(page.getByText('Has not signed yet.')).toHaveCount(2)
  const changed = await PDFDocument.load(made, { updateMetadata: false })
  changed.getPage(0).drawText('and a pony', { x: 72, y: 100 })
  // Packed, as most programs save it, its request can't be found by looking for the words.
  for (const useObjectStreams of [false, true]) {
    await check(await changed.save({ useObjectStreams, updateFieldAppearances: false }))
    await expect(page.getByRole('heading', { name: "Couldn't confirm who has signed" })).toBeVisible()
    await expect(page.getByText(/of 2 signed/)).toHaveCount(0)
  }

  // The signing screen names the certificate too.
  await receive(page, one)
  await expect(intro(page, 'Cid Ray')).toContainText("Signed so far: Bob. Bob's certificate says “Mallory” (bob@example.com).")
  await receive(page, two)
  await expect(page.getByText("OpenInk can't confirm who signed. Bob's certificate says “Mallory”")).toBeVisible()
})

test('a backup has the requests, and an old one does not undo a newer turn', async ({ page }) => {
  const request = asked(TICKS)
  const made = new Uint8Array(await makeRequest(await lease(), request))
  await receive(page, made)
  const settings = async () => {
    await page.goto('/#/settings')
    await expect(page.getByRole('region', { name: 'Data', exact: true })).toBeVisible()
  }
  await settings()
  await button(page, 'Back up everything').click()
  const dialog = page.getByRole('dialog')
  for (const field of await dialog.locator('input[type=password]').all()) await field.fill('correct horse battery')
  const downloading = page.waitForEvent('download')
  await dialog.getByRole('button', { name: 'Back up', exact: true }).click()
  const file = await (await downloading).path()
  type Held = { store: number; records: { requests?: { turns: number }[] } }
  /** The backup, changed. */
  const changed = async (change: (held: Held) => void) => {
    const held = (await unpack(await openBackup('everything', new Blob([readFileSync(file)]), 'correct horse battery'))) as Held
    change(held)
    return Buffer.from(await (await sealBackup('everything', pack(held), 'correct horse battery')).arrayBuffer())
  }
  const choose = async (buffer: Buffer) => {
    await settings()
    await button(page, 'Restore a backup').click()
    await dialog.getByLabel('Backup file').setInputFiles({ name: 'b.openink', mimeType: 'application/octet-stream', buffer })
    await dialog.getByLabel('Backup passphrase').fill('correct horse battery')
    await dialog.getByRole('button', { name: 'Check backup' }).click()
  }
  const restore = async (buffer = readFileSync(file)) => {
    await choose(buffer)
    await expect(dialog).toContainText('has 1 document.')
    await dialog.getByRole('button', { name: 'Replace everything' }).click()
    await expect(cards(page)).toHaveCount(1)
  }
  await receive(page, await ticked(made, request, 1))
  await restore()
  await expect(cards(page)).toContainText("Cid Ray's turn · 1 of 2 signed")
  // Nor does one from before requests were kept.
  await restore(
    await changed((held) => {
      held.store = 7
      delete held.records.requests
    }),
  )
  await expect(cards(page)).toContainText("Cid Ray's turn · 1 of 2 signed")
  // What a backup says of a request has to be what its file says.
  await choose(await changed(({ records }) => void (records.requests![0].turns = 2)))
  await expect(dialog).toContainText('This backup is damaged or incomplete')
  await page.goto('/')

  await removeAll(page)
  await restore()
  await expect(cards(page)).toContainText("Bob's turn · 0 of 2 signed")
})

test('a template is used again for other people, and shares no id with what is made of it', async ({ page }) => {
  await open(page)
  await ask(page, ['Ann Lee', 'ann@example.com'], ['Bob', ''])
  for (const [at, name] of ['Ann Lee', 'Bob'].entries()) {
    await page.getByLabel('Fields for', { exact: true }).selectOption(name)
    await tool(page, 'Checkbox').click()
    const paper = (await page.locator('canvas[data-page="1"]').boundingBox())!
    await page.mouse.click(paper.x + paper.width / 2, paper.y + paper.height / (at + 2))
    await expect(field(page, new RegExp(`^${name} · Checkbox`))).toBeVisible()
  }
  await saved(page)
  await button(page, 'Send').click()
  await button(page, 'Keep as a template').click()
  const keep = page.getByRole('dialog', { name: 'Keep as a template' })
  await keep.getByLabel('Role of Ann Lee').fill('Client')
  await button(page, 'Keep template').click()
  await expect(keep.getByText('Enter a role, like Client.')).toHaveCount(1)
  await expect(keep.getByLabel('Role of Bob')).toBeFocused()
  await keep.getByLabel('Role of Bob').fill('Landlord')
  await keep.getByLabel('Template name').fill('Our lease')
  await button(page, 'Keep template').click()

  const templates = page.getByRole('region', { name: 'Templates' }).getByRole('listitem')
  await expect(templates).toHaveCount(1)
  await expect(templates).toContainText('Client, Landlord')
  await expect(cards(page)).toHaveCount(1)

  const made = []
  for (const [client, landlord] of [['Cid Ray', 'Dee'], ['Eve', 'Fay']]) {
    await button(page, 'Use template Our lease').click()
    await expect(people(page)).toBeVisible()
    await expect(person(page, 1)).toContainText('Client')
    await button(page, 'Next: place fields').click()
    await expect(people(page).getByText('Enter their name.')).toHaveCount(2)
    await person(page, 1).getByLabel('Name').fill(client)
    await person(page, 2).getByLabel('Name').fill(landlord)
    await button(page, 'Next: place fields').click()
    await expect(field(page, new RegExp(`^${client} · Checkbox`))).toBeVisible()
    await expect(field(page, new RegExp(`^${landlord} · Checkbox`))).toBeVisible()
    await saved(page)
    await button(page, 'Send').click()
    await sending(page).getByLabel('Your name').fill('Zoe Ink')
    await button(page, 'Make the PDF').click()
    const { bytes, manifest } = await sent(page)
    expect(manifest.title).toBe('Our lease')
    expect(manifest.people.map(({ name }) => name)).toEqual([client, landlord])
    expect(manifest.fields).toHaveLength(2)
    for (const other of ['Client', 'Landlord', 'Ann Lee', 'ann@example.com']) expect(JSON.stringify(manifest)).not.toContain(other)
    made.push({ bytes, manifest })
    await button(page, 'Done').click()
    await page.goto('/#/')
    await expect(cards(page)).toHaveCount(1 + 2 * made.length) // each is a draft and what was sent
  }
  expect(made[0].manifest.id).not.toBe(made[1].manifest.id)

  const stored = await page.evaluate(
    () =>
      new Promise<{ documents: { id: string; template?: true; people?: unknown; pages: { sourceId: string }[] }[]; sources: { id: string; documentId: string }[] }>((resolve, reject) => {
        const opening = indexedDB.open('openink')
        opening.onsuccess = () => {
          const tx = opening.result.transaction(['documents', 'sources'])
          const [documents, sources] = [tx.objectStore('documents').getAll(), tx.objectStore('sources').getAll()]
          tx.oncomplete = () => resolve({ documents: documents.result, sources: sources.result.map(({ id, documentId }) => ({ id, documentId })) })
          tx.onerror = () => reject(tx.error)
        }
      }),
  )
  expect(stored.sources).toHaveLength(6) // the first draft, the template, two drafts and two that were sent
  for (const { id, pages } of stored.documents) for (const { sourceId } of pages) expect(stored.sources.find((source) => source.id === sourceId)?.documentId).toBe(id)
  const template = stored.documents.find((document) => document.template)!
  expect(JSON.stringify(template.people)).not.toMatch(/Ann|Bob/)

  // It is there to be copied, not opened, and what was made of it does without it.
  await page.goto(`/#/doc/${template.id}`)
  await expect(page.getByRole('alert')).toHaveText('This is a template. Go back to Home and choose it under Templates to use it.')
  await page.goto('/#/')
  await templates.getByRole('button', { name: 'Delete Our lease' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
  await expect(page.getByRole('alertdialog')).toBeHidden()
  await expect(templates).toHaveCount(0)
  await cards(page).filter({ hasText: 'Draft' }).first().getByRole('link').click()
  await expect(field(page, /^Eve · Checkbox/)).toBeVisible()
  await expect(people(page)).toBeHidden()
})
