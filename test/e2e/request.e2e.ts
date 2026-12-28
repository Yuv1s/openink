import { readFileSync } from 'node:fs'
import { PDFDocument, PDFHexString, StandardFonts } from '@cantoo/pdf-lib'
import { expect, test, type Page } from '@playwright/test'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { judgeRequest } from '../../src/lib/request/judge'
import { codeOf } from '../../src/lib/request/message'

// Asking others to sign (BUILDPLAN §11), in the app as built: a request is made and sent by mouse, keyboard and touch,
// and what comes out is judged as whoever opens it does.

let problems: string[]
test.beforeEach(async ({ page }) => {
  problems = []
  page.on('pageerror', (error) => problems.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') problems.push(message.text())
  })
  page.on('request', (request) => {
    if (!/^(blob:)?http:\/\/localhost:5198\//.test(request.url())) problems.push(`a request to ${request.url()}`)
  })
  await page.addInitScript(() => Object.defineProperty(navigator.storage, 'persisted', { value: async () => true }))
})
test.afterEach(() => expect(problems).toEqual([]))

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
const field = (page: Page, name: string) => page.getByRole('button', { name })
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
