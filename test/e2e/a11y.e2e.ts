import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { PDFDocument } from '@cantoo/pdf-lib'
import { expect, test, type ElementHandle, type Page } from '@playwright/test'
import { makeRequest } from '../../src/lib/request/base'
import type { Manifest } from '../../src/lib/request/layer'
import { away, hold, linkTo } from './linking'
import { asked as asks, TICKS } from './signing'
import { SERVER, take } from './window'

// Every screen, and every dialog but those made just like another, looked at by axe, as WCAG 2.1 AA asks for (§3), with
// targets of 44px on a phone. What only a person can judge isn't in here.

const axe = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8')
const letter = readFileSync(fileURLToPath(new URL('../fixtures/contracts/04-offer-letter.pdf', import.meta.url)))
const locked = readFileSync(fileURLToPath(new URL('../fixtures/encrypted/aes-128.pdf', import.meta.url)))

test.beforeAll(() => take())

async function check(page: Page, what: string) {
  // Colours are judged as they end up, and what moves in or out is see-through on its way.
  await page.evaluate(() => {
    const ending = document.getAnimations().filter((one) => one.effect?.getComputedTiming().endTime !== Infinity) // a page that is still opening pulses until it is there
    return Promise.all(ending.map((one) => one.finished.catch(() => {})))
  })
  await page.evaluate(axe)
  const found = await page.evaluate(async () => {
    const { violations } = await (window as unknown as { axe: typeof import('axe-core') }).axe.run()
    return violations.flatMap(({ id, nodes }) =>
      nodes
        // The line under a signature is a picture of what will be on the page, with an ID still to come. Its label says who signed.
        .filter(({ target }) => id !== 'label-content-name-mismatch' || !document.querySelector(`${target.join(' ')}[aria-label*="signed by"]`)?.querySelector('[data-id-line]'))
        .map(({ target, failureSummary }) => `${id}: ${target.join(' ')}: ${failureSummary}`),
    )
  })
  expect.soft(found, what).toEqual([])
  const wide = await page.evaluate(() => [...document.querySelectorAll('[role=dialog], html')].filter((one) => one.scrollWidth > one.clientWidth).map((one) => one.tagName))
  expect.soft(wide, `${what}: wider than there is room for`).toEqual([])
  expect.soft(await page.evaluate(tooSmall), `${what}: targets of less than 44px`).toEqual([])
}

/** On a touch screen, what can be tapped but takes no finger 21px from its middle, however it is drawn. */
function tooSmall() {
  if (!matchMedia('(pointer: coarse)').matches) return []
  const all = [...document.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, summary, [role=option]')]
  return all.flatMap((one) => {
    if (one.closest('[aria-label="Form"], [aria-hidden=true]')) return [] // a form's fields are as large as its author made them
    if (one.matches('p a, p button')) return [] // in a sentence, which WCAG leaves out
    const target = one.closest('label') ?? one
    target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
    const { left, top, width, height } = target.getBoundingClientRect()
    const [x, y] = [left + width / 2, top + height / 2]
    const takes = (dx: number, dy: number) => {
      const [atX, atY] = [x + dx, y + dy]
      if (atX < 0 || atY < 0 || atX >= innerWidth || atY >= innerHeight) return true // the screen's own edge
      return target.contains(document.elementFromPoint(atX, atY))
    }
    if (!takes(0, 0) || !width) return [] // under a dialog, or not shown
    const wide = width >= 43.5 || (takes(-21, 0) && takes(21, 0))
    const tall = height >= 43.5 || (takes(0, -21) && takes(0, 21))
    return wide && tall ? [] : [`${one.ariaLabel ?? target.textContent} (${Math.round(width)} by ${Math.round(height)})`]
  })
}

const asked: Manifest = {
  version: 1,
  id: '0123456789abcdef0123456789abcdef',
  title: 'Offer letter',
  createdAt: '2026-12-28T01:02:03.000Z',
  sender: { name: 'Zoe Ink', email: 'zoe@example.com' },
  people: [
    { id: 'p1', name: 'Bartholomew Montgomery-Featherstonehaugh', email: 'bart@example.com' },
    { id: 'p2', name: 'Cid Ray', email: 'cid@example.com' },
  ],
  fields: [
    { id: 'f1', personId: 'p1', type: 'signature', page: 0, rect: [72, 120, 252, 160], rotation: 0, required: true },
    { id: 'f2', personId: 'p1', type: 'date', page: 0, rect: [72, 90, 172, 108], rotation: 0, required: true },
    { id: 'f3', personId: 'p1', type: 'text', page: 0, rect: [72, 60, 252, 80], rotation: 0, required: false },
    { id: 'f4', personId: 'p2', type: 'signature', page: 0, rect: [320, 120, 500, 160], rotation: 0, required: true },
  ],
}

async function form() {
  const doc = await PDFDocument.create()
  const page = doc.addPage([612, 792])
  const at = (y: number) => ({ x: 72, y, width: 200, height: 20 })
  const fields = doc.getForm()
  fields.createTextField('Full name').addToPage(page, at(700))
  fields.createCheckBox('I have a pet').addToPage(page, { ...at(660), width: 14, height: 14 })
  const state = fields.createDropdown('State')
  state.setOptions(['Ohio', 'Texas'])
  state.addToPage(page, at(620))
  const pay = fields.createRadioGroup('Paid')
  pay.addOptionToPage('Monthly', page, { ...at(580), width: 14, height: 14 })
  pay.addOptionToPage('Yearly', page, { ...at(550), width: 14, height: 14 })
  return Buffer.from(await doc.save())
}

test('a document is opened, signed and downloaded with only the keyboard', async ({ page }) => {
  const focused = page.locator(':focus')
  /** How wide the rings of 2px or more are, together, that can be seen on it, in it, and on the label it stands for, as the drop zone does for its file input. */
  const rings = (element: Element) =>
    [element, ...element.querySelectorAll('*'), element.closest('label') ?? element].reduce((sum, one) => {
      const { boxShadow, outlineStyle } = getComputedStyle(one)
      const wide = [...boxShadow.matchAll(/(\w+\([^)]*\)) 0px 0px 0px (\d+)px/g)].filter(([, color, width]) => Number(width) >= 2 && !/^rgba\(.*, 0\)$|\/ 0\)$/.test(color))
      return wide.reduce((sum, [, , width]) => sum + Number(width), sum) + (outlineStyle === 'none' ? 0 : 2)
    }, 0)
  const settled = () => page.evaluate(() => Promise.all(document.getAnimations().map((one) => one.finished.catch(() => {}))))
  let last: { element: ElementHandle<Element>; rings: number; html: string } | undefined
  /** Tabs to what has this name, where every stop on the way has a name and shows that it is focused. */
  const tabTo = async (name: string | RegExp, back = false) => {
    const wanted = page.getByRole('button', { name, exact: true }).or(page.getByRole('textbox', { name, exact: true })).or(page.getByRole('tab', { name, exact: true }))
    for (let n = 0; n < 60; n++) {
      await page.keyboard.press(back ? 'Shift+Tab' : 'Tab')
      if ((await focused.count()) === 0) continue // the browser's own bar, between the end and the start
      await expect(focused).toHaveAccessibleName(/\S/)
      await settled()
      if (last && (await last.element.evaluate(({ isConnected }) => isConnected))) expect(await last.element.evaluate(rings), last.html).toBeLessThan(last.rings)
      last = { element: (await focused.elementHandle())!, rings: await focused.evaluate(rings), html: await focused.evaluate(({ outerHTML }) => outerHTML.slice(0, 200)) }
      if (await wanted.and(focused).count()) return
    }
    throw new Error(`Tab doesn't reach ${name}`)
  }
  await page.goto('/')
  await expect(page.getByText('Choose a file', { exact: true })).toBeVisible()
  const chooser = page.waitForEvent('filechooser')
  await tabTo(/Choose a file/)
  await page.keyboard.press('Enter')
  await (await chooser).setFiles({ name: 'Offer letter.pdf', mimeType: 'application/pdf', buffer: letter })
  await expect(page.locator('canvas[data-page="1"][data-drawn="worker"]')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Signature', exact: true })).toBeEnabled()

  for (const name of ['Signature', 'Initials', 'Date', 'Text', 'Check', 'Name', 'Email', 'Company', 'Title', 'Cross', 'Whiteout', 'Highlight', 'Image', 'Draw', 'Suggest spots']) await tabTo(name)
  await page.setViewportSize({ width: 375, height: 667 })
  await tabTo('More')
  await page.keyboard.press('Enter')
  for (const name of ['Name', 'Email', 'Company', 'Title', 'Cross', 'Whiteout', 'Highlight', 'Image', 'Draw', 'Suggest spots']) await tabTo(name)
  await page.setViewportSize({ width: 1280, height: 720 })
  await tabTo('Signature')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog', { name: "What's your name?" }).getByLabel('Full name')).toBeFocused()
  await page.keyboard.type('Zoe Ink')
  await page.keyboard.press('Enter')
  const pad = page.getByRole('dialog', { name: 'Add your signature' })
  await expect(pad).toBeVisible()
  if (!(await pad.getByRole('tab', { name: 'Type' }).and(focused).count())) {
    if (!(await pad.getByRole('tab').and(focused).count())) await tabTo(/^(Draw|Type|Upload)$/)
    for (let n = 0; n < 3 && !(await pad.getByRole('tab', { name: 'Type', selected: true }).and(focused).count()); n++) {
      const from = (await focused.elementHandle())!
      await page.keyboard.press('ArrowRight')
      await expect.poll(() => from.evaluate((one) => one === document.activeElement)).toBe(false) // the tabs move the focus a moment later
    }
  }
  await tabTo('Use signature')
  await page.keyboard.press('Enter')
  await expect(pad).toBeHidden()
  const signature = page.getByRole('button', { name: 'Signature, page 1, signed by Zoe Ink', exact: true })
  await expect(page.getByRole('status').getByText('press Enter to put it in the middle')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(signature).toBeFocused()
  const before = (await signature.boundingBox())!
  await page.keyboard.press('Shift+ArrowDown')
  await expect.poll(async () => (await signature.boundingBox())?.y ?? 0).toBeGreaterThan(before.y)
  await page.keyboard.press('d')
  await expect(page.getByRole('button', { name: /^Date, page 1: / })).toBeFocused()

  await tabTo('Finish', true)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog', { name: 'Finish and download' })).toBeVisible()
  const download = page.waitForEvent('download')
  const submit = page.getByRole('button', { name: 'Finish and download', exact: true })
  await expect(submit).toHaveAttribute('aria-disabled', 'false') // the certificate's details are asked for once
  await tabTo('Email')
  await page.keyboard.type('zoe@example.com')
  await tabTo('Finish and download')
  await page.keyboard.press('Enter')
  expect((await download).suggestedFilename()).toBe('Offer letter - signed.pdf')
  await expect(page.getByRole('button', { name: 'Done', exact: true })).toBeFocused()
})

for (const [device, use] of Object.entries({
  'a laptop': {},
  'a phone': { viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
})) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test.describe(`on ${device}, ${colorScheme}`, () => {
      test.use({ ...use, colorScheme })
      const phone = 'isMobile' in use
      const shot = (page: Page, name: string) => page.screenshot({ path: `test/out/ask-${name}-${phone ? 'phone' : 'laptop'}-${colorScheme}.png` })
      const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true })
      const open = async (page: Page, name: string, buffer: Buffer) => {
        await page.goto('/')
        await page.locator('input[type=file][accept*=pdf]').setInputFiles({ name: `${name}.pdf`, mimeType: 'application/pdf', buffer })
        await expect(page.locator('canvas[data-page="1"][data-drawn="worker"]')).toBeVisible()
        await expect(button(page, 'Signature')).toBeEnabled()
      }

      test('the screens around a document', async ({ page }) => {
        await page.goto('/')
        await expect(page.getByText('Choose a file', { exact: true })).toBeVisible()
        await check(page, 'Home')
        await page.evaluate(() => localStorage.removeItem('openink-welcomed'))
        await page.reload()
        await expect(page.getByRole('dialog', { name: 'Sign a PDF in three steps' })).toBeVisible()
        await check(page, 'the first run')
        await button(page, 'Get started').click()
        await page.goto('/#/settings')
        await expect(page.getByRole('region', { name: 'Profile' })).toBeVisible()
        await check(page, 'Settings')
        await button(page, 'Import a certificate').click()
        await check(page, 'importing a certificate')
        await page.keyboard.press('Escape')
        await button(page, /^Back up/).first().click()
        await check(page, 'backing up')
        await page.keyboard.press('Escape')
        await button(page, 'Delete everything').click()
        await check(page, 'deleting everything')
        await page.keyboard.press('Escape')
        await button(page, 'Restore a backup').click()
        await check(page, 'restoring a backup')
        await page.keyboard.press('Escape')
        await page.goto('/#/help')
        await expect(page.getByRole('heading', { name: 'Help' })).toBeVisible()
        for (const question of await page.locator('summary').filter({ visible: true }).all()) await question.click()
        await check(page, 'Help')
        await page.goto('/#/verify')
        await expect(page.getByRole('heading', { name: 'Verify' })).toBeVisible()
        await check(page, 'Verify')
        await page.locator('input[type=file]').setInputFiles({ name: 'letter.pdf', mimeType: 'application/pdf', buffer: letter })
        await expect(page.getByText(/no digital signature/i).first()).toBeVisible()
        await check(page, 'Verify, with an answer')
        await page.goto('/')
        await page.locator('input[type=file]').setInputFiles({ name: 'Locked.pdf', mimeType: 'application/pdf', buffer: locked })
        await expect(page.getByRole('dialog', { name: 'This PDF needs a password' })).toBeVisible()
        await check(page, 'asking for a password')
      })

      test('asking others to sign', async ({ page }) => {
        await open(page, 'Offer letter', letter)
        await button(page, 'Ask others to sign').click()
        const people = page.getByRole('dialog', { name: 'Who needs to sign?' })
        await button(page, 'Add person').click()
        await button(page, 'Next: place fields').click()
        await expect(page.getByText('Enter their name.')).toBeVisible()
        await check(page, 'who signs, without a name')
        for (const [at, name] of ['Ann Lee', 'Bartholomew Montgomery-Featherstonehaugh'].entries()) {
          if (at) await button(page, 'Add person').click()
          await people.getByLabel('Name').nth(at).fill(name)
        }
        await check(page, 'who signs')
        await shot(page, 'people')
        await button(page, 'Next: place fields').click()
        await check(page, 'placing fields')
        for (const name of ['Signature', 'Name', 'Checkbox']) {
          await button(page, name).click()
          await page.getByRole('region', { name: 'Document' }).press('Enter')
        }
        await page.getByLabel('Fields for', { exact: true }).selectOption({ index: 1 })
        await button(page, 'Date').click()
        await page.getByRole('region', { name: 'Document' }).press('Enter')
        await check(page, 'fields for others')
        await shot(page, 'fields')
        await button(page, 'Send').click()
        await page.getByLabel('Your name').fill('Zoe Ink')
        await check(page, 'sending')
        await shot(page, 'send')
        await button(page, 'Keep as a template').click()
        await page.getByLabel('Role of Ann Lee').fill('Client')
        await button(page, 'Keep template').click()
        await expect(page.getByText('Enter a role, like Client.')).toBeVisible()
        await check(page, 'keeping a template, without a role')
        await page.getByLabel(/^Role of Bartholomew/).fill('Landlord')
        await shot(page, 'template')
        await button(page, 'Keep template').click()
        await expect(page.getByRole('region', { name: 'Templates' })).toBeVisible()
        await check(page, 'Home with a template')
        await page.getByRole('button', { name: /^Use template/ }).scrollIntoViewIfNeeded()
        await shot(page, 'templates')
        await button(page, /^Use template/).click()
        await expect(people).toBeVisible()
        await check(page, 'using a template')
        await shot(page, 'roles')
        for (const [at, name] of ['Ann Lee', 'Bartholomew Montgomery-Featherstonehaugh'].entries()) await people.getByLabel('Name').nth(at).fill(name)
        await people.getByLabel('Email').first().fill('ann.lee.of.the.very.long.address@mail.example.com')
        await button(page, 'Next: place fields').click()
        await expect(people).toBeHidden()
        await page.waitForTimeout(350)
        await expect(page.getByText('Saved', { exact: true })).toBeAttached()
        await button(page, 'Send').click()
        await page.getByLabel('Your name').fill('Zoe Ink')
        await button(page, 'Make the link').click()
        await expect(button(page, 'Copy the link')).toBeVisible()
        await check(page, 'a link to send')
        await shot(page, 'link')
        await button(page, 'Stop the link').click()
        await check(page, 'stopping a link')
        await shot(page, 'stop')
        await button(page, 'Cancel').click()
        await button(page, 'Send the PDF instead').click()
        await expect(button(page, 'Save the PDF')).toBeVisible()
        await check(page, 'ready to send')
        await shot(page, 'ready')
        await page.context().route('https://accounts.google.com/**', (route) => route.fulfill({ contentType: 'text/html', body: 'Sign in' }))
        const opening = page.waitForEvent('popup')
        await button(page, 'Send with Gmail').click()
        await (await opening).close()
        await expect(page.getByText('Choose your account')).toBeVisible()
        await check(page, 'sending from Gmail')
        await shot(page, 'sending')
        await page.context().route(`${SERVER}/**`, (route) => route.abort())
        await page.goto('/#/settings')
        await button(page, 'Delete everything').click()
        await page.getByRole('alertdialog').getByRole('button', { name: 'Delete everything' }).click()
        await expect(page.getByRole('alertdialog', { name: "Some links couldn't be stopped" })).toBeVisible()
        await check(page, 'deleting everything, with a link that goes on')
        await shot(page, 'left')
        for (const name of ['send', 'privacy']) {
          await page.goto(`/${name}.html`)
          await check(page, name)
          await shot(page, `page-${name}`)
        }
      })

      test('signing what others asked for', async ({ page }) => {
        await page.goto('/')
        const buffer = Buffer.from(await makeRequest(letter, asked))
        await page.locator('input[type=file][accept*=pdf]').setInputFiles({ name: 'Offer letter - to sign.pdf', mimeType: 'application/pdf', buffer })
        const intro = page.getByRole('dialog', { name: "This is Bartholomew Montgomery-Featherstonehaugh's turn." })
        await expect(intro).toBeVisible()
        await check(page, 'whose turn it is')
        await shot(page, 'turn')
        await button(page, 'Just look').click()
        await check(page, 'just looking')
        await button(page, 'Decline').click()
        await check(page, 'declining')
        await shot(page, 'decline')
        await button(page, 'Close').click()
        await button(page, /^Continue as/).click()
        await check(page, 'fields to fill in')
        await shot(page, 'next')
        await button(page, 'Next field').click()
        await page.getByRole('tab', { name: 'Type' }).click()
        await button(page, /^Use /).click()
        await expect(page.getByText('Every field you need is filled in.')).toBeVisible()
        await check(page, 'fields filled in')
        await shot(page, 'filled')
        await page.getByRole('button', { name: 'Text (optional), page 1' }).click()
        await check(page, 'typing in a field')
        await shot(page, 'text')
        await button(page, 'Cancel').click()
        await button(page, 'Finish').click()
        await check(page, 'finishing')
        await shot(page, 'finish')
        await page.getByRole('dialog').getByRole('button', { name: 'Finish' }).click()
        await expect(page.getByRole('dialog', { name: 'Now send it to Cid Ray' })).toBeVisible()
        await check(page, 'sending it on')
        await shot(page, 'on')
        await button(page, 'Close').click()
        await expect(page.getByText('has signed.')).toBeVisible()
        await check(page, 'signed here')
        await shot(page, 'signed')

        // Sent on, and followed from here.
        await button(page, 'Send it on').click()
        await button(page, 'Send the PDF instead').click()
        const downloading = page.waitForEvent('download')
        await button(page, 'Save the PDF').click()
        const sent = readFileSync(await (await downloading).path())
        await button(page, 'Done').click()
        await button(page, 'Remind Cid Ray').click()
        await check(page, 'reminding')
        await shot(page, 'remind')
        await button(page, 'Close').click()
        await page.goto('/#/')
        await expect(page.getByText('Waiting for Cid Ray · 1 of 2 signed')).toBeVisible()
        await check(page, 'Home, with a request')
        await page.getByText('Waiting for Cid Ray · 1 of 2 signed').scrollIntoViewIfNeeded()
        await shot(page, 'home')
        await page.locator('input[type=file][accept*=pdf]').setInputFiles({ name: 'Old.pdf', mimeType: 'application/pdf', buffer })
        await expect(page.getByText('The PDF you opened is an older copy.')).toBeVisible()
        await check(page, 'an older copy')
        await shot(page, 'older')
        await page.goto('/#/verify')
        await page.locator('input[type=file]').setInputFiles({ name: 'Offer letter.pdf', mimeType: 'application/pdf', buffer: sent })
        await expect(page.getByRole('heading', { name: '1 of 2 signed', exact: true })).toBeVisible()
        await check(page, 'Verify, with a request')
        await page.getByRole('heading', { name: 'Verify a PDF' }).scrollIntoViewIfNeeded()
        await shot(page, 'verify')
      })

      test('signing from a link, and sending it back', async ({ page }) => {
        let made = 0
        /** Opens a link to something that these people are asked to sign. */
        const follow = async (...people: string[]) => {
          const file = await makeRequest(letter, { ...asks(TICKS.slice(0, people.length), people), id: `${++made}`.repeat(32) })
          await page.goto(`/#/sign/${await linkTo(new Uint8Array(file))}`)
        }
        /** Ticks the box, as far as the dialog that signs it. */
        const fill = async () => {
          await button(page, 'Continue').click()
          await page.getByRole('checkbox', { name: 'Checkbox, page 1' }).click()
          await button(page, 'Finish').click()
          await expect(button(page, 'Finish and send back')).toBeVisible()
        }
        const says = (name: string) => expect(page.getByRole('dialog', { name, exact: true })).toBeVisible()

        await page.goto('/#/sign/cut')
        await expect(page.getByRole('alert')).toBeVisible()
        await check(page, 'a link that was cut off')
        await shot(page, 'cut')
        const { there, release } = await hold(page.context(), 'question', 'GET')
        await follow('Bob')
        await there
        await check(page, 'a link being opened')
        await shot(page, 'opening')
        release()
        await expect(button(page, 'Continue')).toBeVisible()
        await fill()
        await check(page, 'finishing, to send it back')
        await shot(page, 'finish-back')
        await button(page, 'Finish and send back').click()
        await says('Sent back through the link')
        await check(page, 'sent back by the last one')
        await shot(page, 'sent-back')

        let back = await away(page.context())
        await follow('Cid Ray', asked.people[0].name)
        await expect(button(page, 'Try again')).toBeVisible()
        await check(page, 'a link with the server away')
        await shot(page, 'away')
        await back()
        await button(page, 'Try again').click()
        await fill()
        back = await away(page.context())
        await button(page, 'Finish and send back').click()
        await says('Not confirmed yet')
        await check(page, 'not confirmed yet')
        await shot(page, 'not-yet')
        await back()
        await button(page, 'Try again').click()
        await expect(page.getByText('Your signature went back through the link.')).toBeVisible()
        await check(page, 'sent back, with somebody next')
        await shot(page, 'back-and-on')

        await follow('Bob')
        await fill()
        await take({ turn: 1000 })
        await button(page, 'Finish and send back').click()
        await says('Not sent back')
        await take()
        await check(page, 'what cannot go back')
        await shot(page, 'never')
      })

      test('a document being signed', async ({ page }) => {
        await open(page, 'Offer letter', letter)
        await check(page, 'the document')
        await button(page, 'Signature').click()
        await page.getByRole('dialog', { name: "What's your name?" }).getByLabel('Full name').fill('Zoe Ink')
        await check(page, 'asking for a name')
        await button(page, 'Continue').click()
        const pad = page.getByRole('dialog', { name: 'Add your signature' })
        for (const tab of ['Draw', 'Upload', 'Type']) {
          await pad.getByRole('tab', { name: tab }).click()
          await check(page, `the signature pad, ${tab}`)
        }
        await button(page, 'Use signature').click()
        await expect(pad).toBeHidden()
        const { x, y, width, height } = (await page.locator('canvas[data-page="1"]').boundingBox())!
        await page.mouse.click(x + width / 2, y + Math.min(height / 2, 300))
        await expect(page.getByRole('button', { name: /^Signature, page 1/ })).toBeVisible()
        await check(page, 'a chosen signature')
        await button(page, 'Signature').click()
        await button(page, 'Change').click()
        await expect(page.getByRole('dialog', { name: 'Your signatures' })).toBeVisible()
        await check(page, 'the saved signatures')
        await page.keyboard.press('Escape')
        await page.keyboard.press('Escape')
        await page.getByRole('button', { name: /^Signature, page 1/ }).click()
        if (phone) await button(page, 'Properties').click()
        await expect(page.getByRole('complementary', { name: 'Properties' })).toBeVisible()
        await check(page, 'the properties')
        await page.keyboard.press('Escape')
        await page.keyboard.press('Escape')
        await page.keyboard.press('Control+k')
        await expect(page.getByRole('dialog', { name: 'Commands' })).toBeVisible()
        await check(page, 'the commands')
        await page.keyboard.press('Escape')
        await button(page, 'Finish').click()
        await expect(page.getByRole('dialog', { name: 'Finish and download' })).toBeVisible()
        await check(page, 'Finish')
        await page.getByLabel('Email').fill('zoe@example.com')
        const downloading = page.waitForEvent('download')
        await page.locator('button[type=submit][aria-disabled=false]').click()
        const signed = readFileSync(await (await downloading).path())
        await expect(page.getByRole('dialog', { name: 'Your signed PDF is ready' })).toBeVisible()
        await check(page, 'the signed PDF')
        await button(page, 'Done').click()
        if ((await button(page, 'Pages').getAttribute('aria-expanded')) === 'false') await button(page, 'Pages').click()
        const add = page.locator('input[type=file][accept*=pdf]').first()
        await add.setInputFiles({ name: 'Not.pdf', mimeType: 'application/pdf', buffer: Buffer.from('nothing like one') })
        await expect(page.getByRole('dialog', { name: "That PDF wasn't added" })).toBeVisible()
        await check(page, 'a PDF that was not added')
        await button(page, 'Close').click()
        await add.setInputFiles({ name: 'More.pdf', mimeType: 'application/pdf', buffer: letter })
        await expect(page.getByRole('dialog', { name: 'Add More.pdf' })).toBeVisible()
        await check(page, 'adding a PDF')
        await button(page, 'Cancel').click()
        await page.getByRole('link', { name: 'Home' }).click()
        await expect(page.getByRole('link', { name: 'Offer letter' })).toBeVisible()
        await check(page, 'Home, with a document')
        await button(page, 'Delete Offer letter').click()
        await expect(page.getByRole('alertdialog')).toBeVisible()
        await check(page, 'deleting a document')
        await page.keyboard.press('Escape')
        await page.goto('/#/settings')
        await expect(button(page, 'New signature')).toBeVisible()
        await check(page, 'Settings, with a signature and a certificate')
        await page.getByRole('region', { name: 'My signatures' }).getByRole('button', { name: /^Delete / }).click()
        await check(page, 'deleting a signature')
        await page.keyboard.press('Escape')
        await page.goto('/#/verify')
        await page.locator('input[type=file]').setInputFiles({ name: 'signed.pdf', mimeType: 'application/pdf', buffer: signed })
        await expect(page.getByText('Signed by', { exact: true })).toBeVisible()
        await check(page, 'Verify, with a signature')
      })

      test('a form', async ({ page }) => {
        await open(page, 'Form', await form())
        await expect(page.getByLabel('Full name')).toBeVisible()
        await check(page, 'the form')
        await page.getByLabel('Full name').fill('Zoe Ink')
        await check(page, 'the form, being filled in')
      })
    })
  }
}
