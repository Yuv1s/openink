import { readFileSync } from 'node:fs'
import { PDFDocument } from '@cantoo/pdf-lib'
import { expect, type Browser, type BrowserContext, type Locator, type Page, type Route } from '@playwright/test'
import { newCode, newOwner, today } from '../../src/lib/link/code'
import { makeRequest } from '../../src/lib/request/base'
import { add, addresses, away, button, card, cards, comesToFront, copied, give, headersOf, hold, home, link, links, linkTo, looks, openCard, opened, prepare, remove, sent, signsBy, sizesOf, states, stop, ticked, TOO_MUCH, turnsIn, unclear, watched } from './linking'
import { asked, asksToStay, fillable, intro, scribble, TICKS, use } from './signing'
import { SERVER, take, test } from './window'

// Whoever gets a link opens it, signs and gives it back through it (BUILDPLAN §11, Phase 8d), in the app as built and with
// the real link server run on this machine.

watched()
let guests: BrowserContext[]
let codes: string[]
test.beforeEach(() => {
  guests = []
  codes = []
})
test.afterEach(async () => {
  await Promise.all(guests.map((context) => context.close()))
  const asked = addresses.map((address) => address.split('#')[0]) // what is after it stays in the browser
  expect(asked.filter((address) => codes.some((code) => address.includes(code)))).toEqual([])
})

const NOT_SIGNABLE = 'This link has no PDF that OpenInk can sign. Ask the sender for a new one.'
const ENDED = 'This link has ended or was stopped. Ask the sender for a new one.'
const CUT = "This link isn't complete. Copy all of it from the message you got, or ask the sender to send it again."
const AWAY = "OpenInk couldn't reach the server that carries the links. Check your connection, then try again."
const JUNK = new TextEncoder().encode('not a signature')

/** The browser of somebody who never had OpenInk. */
async function guest(browser: Browser) {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } })
  guests.push(context)
  await prepare(context, true)
  return context.newPage()
}
async function follow(page: Page, code: string) {
  if (code) codes.push(code)
  await page.goto(`/#/sign/${code}`)
}
async function visit(browser: Browser, code: string) {
  const page = await guest(browser)
  await follow(page, code)
  return page
}

/** What Zoe asks these people to sign: a box for each, or these fields. */
async function lease(people = ['Bob'], fields = TICKS.slice(0, people.length), pages = 1) {
  const doc = await PDFDocument.create()
  for (let page = 0; page < pages; page++) doc.addPage([612, 792])
  return new Uint8Array(await makeRequest(await doc.save(), asked(fields, people)))
}
const finishing = (page: Page) => page.getByRole('dialog', { name: 'Finish signing' })
/** Ticks the box of whoever's turn it is, as far as the dialog that finishes it. */
async function fills(page: Page, name = 'Bob') {
  await expect(intro(page, name)).toBeVisible()
  await button(page, 'Continue').click()
  await page.getByRole('checkbox', { name: /^Checkbox.*, page 1$/ }).click()
  await button(page, 'Finish').click()
  await expect(finishing(page)).toBeVisible()
}
/** The same, and signs. What comes of sending it back is for each test to see. */
async function signs(page: Page, name = 'Bob') {
  await fills(page, name)
  await button(finishing(page), 'Finish and send back').click()
  await expect(finishing(page)).toBeHidden()
}
const sentBack = (page: Page) => page.getByRole('dialog', { name: 'Sent back through the link', exact: true })
const notYet = (page: Page) => page.getByRole('dialog', { name: 'Not sent back yet', exact: true })
const unsure = (page: Page) => page.getByRole('dialog', { name: 'Not confirmed yet', exact: true })
const never = (page: Page) => page.getByRole('dialog', { name: 'Not sent back', exact: true })
async function saved(page: Page, name: string) {
  const downloading = page.waitForEvent('download')
  await button(page, name).click()
  return new Uint8Array(readFileSync(await (await downloading).path()))
}
/** How much of anything is on this device. */
const kept = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const opening = indexedDB.open('openink')
        opening.onsuccess = () => {
          const stores = Array.from(opening.result.objectStoreNames)
          const tx = opening.result.transaction(stores)
          const counts = stores.map((name) => tx.objectStore(name).count())
          tx.oncomplete = () => {
            opening.result.close()
            resolve(counts.reduce((sum, { result }) => sum + result, 0))
          }
        }
      }),
  )

test('two people sign one request from one link, each in a private window, and it is back with the sender', async ({ page, browser }) => {
  const { code } = await sent(page, ['Bob', 'Cid Ray'])

  const bob = await visit(browser, code)
  await expect(intro(bob, 'Bob')).toBeVisible()
  await expect(bob).toHaveURL(/#\/doc\/[^/]+$/) // in place of the link
  await expect(bob.getByRole('dialog')).toHaveCount(1) // the first cards don't come in between
  await signs(bob)
  const on = link(bob, 'Now send it to Cid Ray')
  await expect(on).toContainText('Your signature went back through the link.')
  await expect(on).toContainText("so send it only to Cid Ray. Whoever got it earlier can still open it, and could sign in Cid Ray's place.")
  expect(await copied(bob, 'Now send it to Cid Ray')).toBe(code)
  await button(bob, 'Done').click()
  await expect(bob.getByText('Waiting for Cid Ray.')).toBeVisible()
  expect(await bob.evaluate(() => localStorage.getItem('openink-welcomed'))).toBeNull() // and they weren't seen

  const cid = await visit(browser, code)
  await signs(cid, 'Cid Ray')
  await expect(sentBack(cid)).toContainText('Everyone has signed. If the link came from Zoe Ink, they get it the next time they open OpenInk.')
  await expect(sentBack(cid).getByRole('button')).toHaveText(['Save a copy', 'Done'])
  expect(await turnsIn(await saved(cid, 'Save a copy'))).toBe(2)
  await button(cid, 'Done').click()
  await expect(cid.getByText('Everyone has signed. Sent back through the link.')).toBeVisible()

  await home(page)
  await expect(card(page)).toContainText('2 of 2 signed')
  // From now on the link opens the finished copy, for the first one too.
  for (const one of [bob, await guest(browser)]) {
    await follow(one, code)
    await expect(one.getByText('Everyone has signed.', { exact: true })).toBeVisible() // neither sent back the last one
  }
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })

  test('three fields are signed from a link and sent back in 10 taps', async ({ browser }) => {
    const code = await linkTo(await lease(['Bob'], [{ page: 1 }, { type: 'initials', page: 1 }, { type: 'text', page: 1 }], 3))
    const page = await visit(browser, code)
    let taps = 0
    const tap = async (target: Locator) => {
      taps += 1
      await target.tap()
    }
    await expect(intro(page, 'Bob')).toContainText('There are 3 fields for you.')
    await tap(button(page, 'Continue'))
    await expect(page.getByText('Page 2 of 3')).toBeVisible() // where they have to sign
    for (const left of ['3 fields left', '2 fields left']) {
      await expect(page.getByText(left)).toBeVisible()
      await tap(button(page, 'Next field'))
      await scribble(page)
      await tap(use(page))
    }
    await expect(page.getByText('1 field left')).toBeVisible()
    await tap(button(page, 'Next field'))
    await expect(page.getByRole('textbox', { name: 'Text' })).toBeFocused()
    await page.keyboard.type('Flat 2')
    await tap(button(page, 'Done'))
    await expect(page.getByText('Every field you need is filled in.')).toBeVisible()
    await tap(button(page, 'Finish'))
    await tap(button(finishing(page), 'Finish and send back'))
    await expect(sentBack(page)).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
    await tap(button(page, 'Done'))
    await expect(page.getByText('Everyone has signed. Sent back through the link.')).toBeVisible()
    expect(taps).toBeLessThanOrEqual(10)
    expect(await turnsIn(await opened(code))).toBe(1)
  })
})

// Opening.

/** The code of a link that ended yesterday. */
function past() {
  const bytes = Buffer.from(newCode(), 'base64url')
  bytes.writeUInt16BE(today() - 1, 16)
  return bytes.toString('base64url')
}
async function stopped(page: Page) {
  const { code } = await sent(page)
  await page.goto('/#/')
  await remove(page)
  await expect.poll(() => sizesOf(code)).toBeUndefined()
  return code
}
for (const [what, make, says] of [
  ['has ended', async () => past(), ENDED],
  ['was stopped', stopped, ENDED],
  ['was cut off', async () => newCode().slice(0, -1), CUT],
  ['has no code', async () => '', CUT],
  ['has no PDF', () => linkTo(JUNK), NOT_SIGNABLE],
  ['has a PDF that asks nobody to sign', async () => linkTo(new Uint8Array(await (await PDFDocument.create()).save())), NOT_SIGNABLE],
] as const)
  test(`a link that ${what} says so, and nothing of it is kept`, async ({ page, browser }) => {
    const other = await visit(browser, await make(page))
    await expect(other.getByRole('alert')).toHaveText(says)
    await expect(button(other, 'Try again')).toHaveCount(0)
    await other.getByRole('link', { name: 'Back to Home' }).click()
    await expect(other.getByRole('dialog', { name: 'Sign a PDF in three steps' })).toBeVisible() // they are new here
    expect(await kept(other)).toBe(0)
  })

test('a link whose PDF was changed on the way has nothing to sign', async ({ browser }) => {
  const code = await linkTo(await lease())
  const page = await guest(browser)
  await page.context().route(`${SERVER}/v1/parts/0`, async (route) => {
    const response = await route.fetch()
    const body = await response.body()
    body[body.length >> 1] ^= 1
    await route.fulfill({ response, body })
  })
  await follow(page, code)
  await expect(page.getByRole('alert')).toHaveText(NOT_SIGNABLE)
  expect(await kept(page)).toBe(0)
})

test('the server is away as a link is opened', async ({ browser }) => {
  const code = await linkTo(await lease())
  const page = await guest(browser)
  const back = await away(page.context())
  await follow(page, code)
  const alert = page.getByRole('alert')
  await expect(alert).toHaveText(AWAY)
  // The address is still the link, so loading the page again tries once more, as the button does.
  for (const again of [() => page.reload(), () => button(page, 'Try again').click()]) {
    const before = looks()
    await again()
    await expect.poll(looks).toBeGreaterThan(before)
    await expect(alert).toHaveText(AWAY)
  }
  expect(await kept(page)).toBe(0)
  await back()
  await button(page, 'Try again').click()
  await expect(intro(page, 'Bob')).toBeVisible()
})

for (const [what, store] of [
  ['its PDF', 'documents'],
  ['the link itself', 'links'],
])
  test(`a link is opened where there is no room for ${what}, and again once there is`, async ({ browser }) => {
    const code = await linkTo(await lease())
    const page = await guest(browser)
    await fillable(page, store)
    await page.addInitScript(() => Object.assign(window, { full: true }))
    await follow(page, code)
    await expect(page.getByRole('alert')).toHaveText('This device is out of space. Delete a document or free up some room, then try again.')
    await page.evaluate(() => Reflect.deleteProperty(window, 'full'))
    await button(page, 'Try again').click()
    await expect(intro(page, 'Bob')).toBeVisible()
    expect(await links(page)).toMatchObject([{ code, state: 'live', first: 0, sent: 0 }])
    await page.goto('/#/')
    await expect(cards(page)).toHaveCount(1)
  })

test('what is on this device opens from its link, also when the server is away or the link was stopped', async ({ page, browser }) => {
  const { code, owner } = await sent(page)
  const bob = await visit(browser, code)
  await expect(intro(bob, 'Bob')).toBeVisible()
  const at = bob.url()
  const again = async () => {
    await bob.goto('/#/')
    await follow(bob, code)
    await expect(intro(bob, 'Bob')).toBeVisible()
    expect(bob.url()).toBe(at)
  }
  await again()
  const back = await away(bob.context())
  await again()
  await back()
  await fetch(`${SERVER}/v1/envelope`, { method: 'DELETE', headers: { ...(await headersOf(code)), 'X-Owner': owner } })
  await again()
  expect(await states(bob)).toEqual(['ended'])
  // It can still be signed. Only the way back is another one.
  await fills(bob)
  await button(finishing(bob), 'Finish').click()
  await expect(bob.getByRole('dialog', { name: 'Now send it back to Zoe Ink' })).toBeVisible()
  expect(await turnsIn(await saved(bob, 'Save the PDF'))).toBe(1)
})

test('the device that made a link can open it too, and still stop it', async ({ page }) => {
  const { code, owner } = await sent(page)
  await openCard(page)
  const at = page.url()
  await page.goto('/#/')
  await follow(page, code)
  await expect(page).toHaveURL(at)
  expect(await links(page)).toMatchObject([{ code, owner, state: 'live' }])
  await openCard(page)
  await button(page, 'Remind Bob').click()
  await stop(page)
  await expect(page.getByText('The link is stopped.')).toBeVisible()
  expect(await sizesOf(code)).toBeUndefined()
})

test('Back goes to where somebody was before the link, not to the link', async ({ browser }) => {
  const code = await linkTo(await lease())
  const page = await guest(browser)
  await page.goto('/#/settings')
  await follow(page, code)
  await expect(intro(page, 'Bob')).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL(/#\/settings$/)
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible()
})

test('a link to another copy of what is here says so, and changes nothing', async ({ page }) => {
  const file = await lease(['Bob', 'Cid Ray'])
  const code = await linkTo(file)
  await signsBy(code)
  await page.goto('/')
  await give(page, 'Lease.pdf', await ticked(file))
  await expect(intro(page, 'Cid Ray')).toBeVisible()
  const before = await kept(page)
  await follow(page, code)
  await expect(page.getByRole('alert')).toHaveText('“Lease.pdf” is another copy of a PDF you already have here, signed separately. OpenInk kept the one it had, which is on Home. Ask the people who signed which copy counts.')
  await expect(button(page, 'Try again')).toHaveCount(0)
  expect(await kept(page)).toBe(before)
})

test('a link with something that is no signature opens at the last good version, and takes nothing back', async ({ browser }) => {
  const code = await linkTo(await lease(['Bob', 'Cid Ray']))
  await signsBy(code)
  await add(code, JUNK)
  const page = await visit(browser, code)
  await expect(intro(page, 'Cid Ray')).toBeVisible()
  expect(await links(page)).toMatchObject([{ state: 'broken', sent: 1 }])
  await fills(page, 'Cid Ray')
  await button(finishing(page), 'Finish').click()
  await expect(never(page)).toContainText("Your signature is kept on this device, but can't go back through the link, because the link has ended or stopped working.")
  await button(page, 'Send the PDF instead').click()
  await expect(page.getByRole('dialog', { name: 'Now send it back to Zoe Ink' })).toBeVisible()
  expect(await sizesOf(code)).toHaveLength(3)
})

test("what can't be judged says nothing bad of a link, as it opens and as it takes a signature", async ({ browser }) => {
  const file = await lease()
  const code = await linkTo(file)
  await add(code, TOO_MUCH)
  const page = await guest(browser)
  await unclear(page)
  await follow(page, code)
  await expect(intro(page, 'Bob')).toBeVisible()
  await signs(page)
  await expect(unsure(page)).toContainText("Your signature is kept on this device, but OpenInk can't tell if it was sent back. OpenInk couldn't check everything in the link. OpenInk tries again each time it opens.")
  await expect(button(page, 'Try again')).toBeVisible()
  expect(await links(page)).toMatchObject([{ state: 'live', sent: 0 }])

  // The same for the very PDF.
  await follow(page, await linkTo(new Uint8Array(Buffer.concat([file, TOO_MUCH]))))
  await expect(page.getByRole('alert')).toHaveText('Something went wrong. Try again.')
  await expect(button(page, 'Try again')).toBeVisible()
})

// Sending it back.

test('the server is away as somebody finishes, and has the signature once they try again', async ({ browser }) => {
  const code = await linkTo(await lease(['Bob', 'Cid Ray']))
  const page = await visit(browser, code)
  await expect(intro(page, 'Bob')).toBeVisible()
  const back = await away(page.context())
  await signs(page)
  await expect(unsure(page)).toContainText("Your signature is kept on this device, but OpenInk can't tell if it was sent back. OpenInk couldn't reach the server that carries the links. OpenInk tries again each time it opens.")
  await expect(button(page, 'Send the PDF instead')).toBeVisible()
  const before = looks()
  await button(page, 'Try again').click()
  await expect.poll(looks).toBeGreaterThan(before)
  await expect(unsure(page)).toBeVisible()
  await back()
  await button(page, 'Try again').click()
  await expect(link(page, 'Now send it to Cid Ray')).toContainText('Your signature went back through the link.')
  expect(await turnsIn(await opened(code))).toBe(1)
})

test('a signature that is waiting goes by itself as OpenInk opens, on any screen', async ({ browser }) => {
  const code = await linkTo(await lease())
  const page = await visit(browser, code)
  await expect(intro(page, 'Bob')).toBeVisible()
  const back = await away(page.context())
  await signs(page)
  await expect(unsure(page)).toBeVisible()
  await page.goto('/#/settings')
  await back()
  await page.reload()
  await expect.poll(async () => (await sizesOf(code))!.length).toBe(2)
  await openCard(page)
  await expect(page.getByText('Everyone has signed. Sent back through the link.')).toBeVisible()
})

test('a signature that is waiting goes as the window comes to the front, once a minute at most, and the open dialog says so', async ({ browser }) => {
  const code = await linkTo(await lease())
  const page = await guest(browser)
  await page.clock.install()
  await follow(page, code)
  await expect(intro(page, 'Bob')).toBeVisible()
  const back = await away(page.context())
  await signs(page)
  await expect(unsure(page)).toBeVisible()
  await back()
  const before = looks()
  await comesToFront(page)
  await page.waitForTimeout(500)
  expect(looks()).toBe(before)
  await page.clock.fastForward(61_000)
  await comesToFront(page)
  await expect(sentBack(page)).toBeVisible()
  expect(await turnsIn(await opened(code))).toBe(1)
})

test('a link that is opened after signing gets the signature only once that is agreed to', async ({ page }) => {
  // Anybody with the PDF as it was can make such a link.
  const file = await lease()
  const code = await linkTo(file)
  codes.push(code)
  await page.goto('/')
  await give(page, 'Lease.pdf', file)
  await fills(page)
  await button(finishing(page), 'Finish').click()
  await expect(finishing(page)).toBeHidden()
  await follow(page, code)
  await expect(page).toHaveURL(/#\/doc\/[^/]+$/)
  expect(await links(page)).toMatchObject([{ code, state: 'live', sent: 0 }])
  // Not as OpenInk opens, nor on Home, nor as the link is opened again.
  const before = looks()
  await home(page)
  await expect.poll(looks).toBeGreaterThan(before)
  await expect(card(page)).toContainText('1 of 1 signed')
  await follow(page, code)
  await expect(page).toHaveURL(/#\/doc\/[^/]+$/)
  await page.waitForTimeout(500)
  expect(await sizesOf(code)).toHaveLength(1)
  await button(page, 'Send it back').click()
  await expect(page.getByRole('dialog')).toContainText("the last signature isn't in it. If you add it, everyone who has that link gets it too.")
  await page.waitForTimeout(500)
  expect(await sizesOf(code)).toHaveLength(1)
  await button(page, 'Add it to the link').click()
  await expect(sentBack(page)).toBeVisible()
  expect(await turnsIn(await opened(code))).toBe(1)
})

test("a signature isn't added to an earlier signer's link before that is agreed to", async ({ browser }) => {
  const code = await linkTo(await ticked(await lease(['Bob', 'Cid Ray'])))
  const page = await visit(browser, code)
  await fills(page, 'Cid Ray')
  await button(finishing(page), 'Finish').click()
  await expect(button(page, 'Add it to the link')).toBeVisible()
  await button(page, 'Send the PDF instead').click()
  await page.reload()
  await expect(page.getByText('Everyone has signed.')).toBeVisible()
  await page.waitForTimeout(500)
  expect(await sizesOf(code)).toHaveLength(1)
  await button(page, 'Send it back').click()
  await button(page, 'Add it to the link').click()
  await expect.poll(async () => (await sizesOf(code))!.length).toBe(2)
})

for (const isStopped of [false, true])
  test(`of two links for a PDF a signature goes back through the one opened last${isStopped ? ', and through none when that one was stopped' : ''}`, async ({ browser }) => {
    const file = await lease()
    const owner = newOwner()
    const [code, other] = [await linkTo(file, owner), await linkTo(file)]
    const page = await visit(browser, code)
    await expect(intro(page, 'Bob')).toBeVisible()
    await follow(page, other)
    await expect(page).toHaveURL(/#\/doc\//)
    if (isStopped) await fetch(`${SERVER}/v1/envelope`, { method: 'DELETE', headers: { ...(await headersOf(code)), 'X-Owner': owner } })
    await follow(page, code)
    await expect(page).toHaveURL(/#\/doc\//)
    await fills(page)
    if (isStopped) {
      await button(finishing(page), 'Finish').click()
      await expect(button(page, 'Save the PDF')).toBeVisible()
    } else {
      await button(finishing(page), 'Finish and send back').click()
      await expect(sentBack(page)).toBeVisible()
      expect(await sizesOf(code)).toHaveLength(2)
    }
    expect(await sizesOf(other)).toHaveLength(1)
  })

test('a signature goes back through the link it was signed for, also when another tab opens a newer one', async ({ browser }) => {
  const file = await lease()
  const [code, newer] = [await linkTo(file), await linkTo(file)]
  const page = await visit(browser, code)
  await fills(page)
  const other = await page.context().newPage()
  await follow(other, newer)
  await expect(intro(other, 'Bob')).toBeVisible()
  await button(finishing(page), 'Finish and send back').click()
  await expect(sentBack(page)).toBeVisible()
  expect(await sizesOf(code)).toHaveLength(2)
  expect(await sizesOf(newer)).toHaveLength(1)
})

for (const how of ['closed', 'loaded again'])
  test(`a signature goes back when OpenInk opens again, with the page ${how} just as it is made`, async ({ browser }) => {
    const code = await linkTo(await lease())
    const page = await guest(browser)
    await page.addInitScript((how) => {
      const put = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function (...record) {
        // Once the signature is kept, so too late to call it off.
        if (this.name === 'requests' && 'goes' in window)
          this.transaction.addEventListener('complete', () => {
            if (how === 'closed') document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
            else window.location.reload()
          })
        return put.apply(this, record)
      }
    }, how)
    await follow(page, code)
    await fills(page)
    await page.evaluate(() => Object.assign(window, { goes: true }))
    const back = how === 'closed' ? await away(page.context()) : undefined // or it goes before the dialog has faded out
    await button(finishing(page), 'Finish and send back').click()
    await expect(finishing(page)).toBeHidden()
    await expect(page.getByText('Everyone has signed.')).toBeVisible()
    if (back) {
      await expect(page.getByRole('dialog')).toHaveCount(0)
      expect(await sizesOf(code)).toHaveLength(1)
      await back()
      await page.reload()
    }
    await expect.poll(async () => (await sizesOf(code))!.length).toBe(2)
    expect(await turnsIn(await opened(code))).toBe(1)
  })

test("what the sender signs last isn't added by itself to a link that they only opened", async ({ page }) => {
  const code = await linkTo(await ticked(await lease(['Bob', 'Zoe Ink'])))
  await follow(page, code)
  await fills(page, 'Zoe Ink')
  const before = looks()
  await button(finishing(page), 'Finish').click()
  await expect(finishing(page)).toBeHidden()
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Save the PDF' })).toBeVisible()
  await page.reload()
  await expect.poll(looks).toBeGreaterThanOrEqual(before)
  await page.waitForTimeout(500)
  expect(await sizesOf(code)).toHaveLength(1)
})

test('the server is away as the sender looks, which is no error, and what was signed comes in later', async ({ page }) => {
  await page.clock.install()
  const { code } = await sent(page)
  await signsBy(code)
  const back = await away(page.context())
  const before = looks()
  await home(page)
  await expect.poll(looks).toBeGreaterThan(before)
  await expect(card(page)).toContainText('Waiting for Bob · 0 of 1 signed')
  await expect(card(page)).not.toContainText('link')
  await expect(page.getByRole('alert')).toHaveCount(0)
  await back()
  await page.clock.fastForward(61_000)
  await comesToFront(page)
  await expect(card(page)).toContainText('1 of 1 signed')
})

for (const [what, before, says] of [
  ["that doesn't fit", () => take({ turn: 1000 }), "it doesn't fit"],
  ['whose link was stopped meanwhile', undefined, 'the link has ended or stopped working'],
] as const)
  test(`a signature ${what} is kept, and sent as a PDF`, async ({ page, browser }) => {
    const { code, owner } = await sent(page)
    const bob = await visit(browser, code)
    await fills(bob)
    if (before) await before()
    else await fetch(`${SERVER}/v1/envelope`, { method: 'DELETE', headers: { ...(await headersOf(code)), 'X-Owner': owner } })
    await button(finishing(bob), 'Finish and send back').click()
    await expect(never(bob)).toContainText(`Your signature is kept on this device, but can't go back through the link, because ${says}.`)
    await expect(button(bob, 'Try again')).toHaveCount(0)
    await button(bob, 'Send the PDF instead').click()
    await expect(bob.getByRole('dialog', { name: 'Now send it back to Zoe Ink' })).toBeVisible()
    const file = await saved(bob, 'Save the PDF')
    expect(await turnsIn(file)).toBe(1)

    // It gets there that way too.
    await page.goto('/#/')
    await give(page, 'Lease - signed.pdf', file)
    await expect(page.getByText('Everyone has signed.')).toBeVisible()
  })

for (const [what, most, says] of [
  ["over today's limit", { day: 0 }, "Your network has reached today's limit for links."],
  ['that the server has no room for', { bytes: 0 }, 'The server that carries the links is full right now.'],
] as const)
  test(`a signature ${what} can be sent back later`, async ({ browser }) => {
    const code = await linkTo(await lease())
    const page = await visit(browser, code)
    await fills(page)
    await take(most)
    await button(finishing(page), 'Finish and send back').click()
    await expect(notYet(page)).toContainText(`Your signature is kept on this device, but not sent back yet. ${says} OpenInk tries again each time it opens.`)
    await take()
    await button(page, 'Try again').click()
    await expect(sentBack(page)).toBeVisible()
  })

for (const [what, then] of [
  ['the answer is lost', (route: Route) => route.abort()],
  ['it goes there twice', (route: Route) => route.continue()],
] as const)
  test(`a signature that has arrived is sent back, also when ${what}`, async ({ browser }) => {
    const code = await linkTo(await lease())
    const page = await visit(browser, code)
    let isFirst = true
    await page.context().route(`${SERVER}/v1/parts/*`, async (route) => {
      if (route.request().method() !== 'PUT' || !isFirst) return route.fallback()
      isFirst = false
      await route.fetch()
      await then(route)
    })
    await signs(page)
    if (what === 'the answer is lost') {
      await expect(unsure(page)).toBeVisible()
      await button(page, 'Try again').click()
    }
    await expect(sentBack(page)).toBeVisible()
    expect(await sizesOf(code)).toHaveLength(2)
  })

test('two people sign at once: the later one hears who was first, and so does the sender', async ({ page, browser }) => {
  const { code } = await sent(page, ['Bob', 'Cid Ray'])
  const mallory = await visit(browser, code)
  await fills(mallory)
  await mallory.getByLabel('Full name').fill('Mallory Fox')
  await mallory.getByLabel('Email').fill('mallory@example.com')
  const { there, release } = await hold(mallory.context(), 'question', 'PUT')
  await button(finishing(mallory), 'Finish and send back').click()
  await there
  const bob = await visit(browser, code)
  await signs(bob)
  await expect(link(bob, 'Now send it to Cid Ray')).toContainText('Your signature went back through the link.')
  release()
  await expect(never(mallory)).toContainText(
    "Your signature is kept on this device, but can't go back through the link, because somebody else signed first. The signature in the link is by “Bob” (bob@example.com), and the one here by “Mallory Fox” (mallory@example.com). Ask Zoe Ink which one counts.",
  )
  await expect(button(mallory, 'Try again')).toHaveCount(0)
  await button(mallory, 'Send the PDF instead').click()
  const file = await saved(mallory, 'Save the PDF')
  expect(await sizesOf(code)).toHaveLength(2)
  await home(mallory)
  await expect(card(mallory)).toContainText('Waiting for Cid Ray · 1 of 2 signed · Another copy was signed through the link')

  // The sender gets Mallory's as a file, before they see what is in the link.
  const back = await away(page.context())
  await page.goto('/#/')
  await give(page, 'Lease - signed.pdf', file)
  await expect(page.getByText('Bob has signed.')).toBeVisible()
  await back()
  await home(page)
  await expect(card(page)).toContainText("Cid Ray's turn · 1 of 2 signed · Another copy was signed through the link")
})

test('a signature that there is no room for here goes back all the same', async ({ browser }) => {
  const code = await linkTo(await lease())
  const page = await guest(browser)
  await fillable(page)
  await follow(page, code)
  await fills(page)
  await page.evaluate(() => Object.assign(window, { full: true }))
  await button(finishing(page), 'Finish and send back').click()
  await expect(sentBack(page)).toBeVisible()
  expect(await asksToStay(page)).toBe(false)
  expect(await turnsIn(await opened(code))).toBe(1)
  expect(await turnsIn(await saved(page, 'Save the PDF'))).toBe(1)
})

for (const way of ['Save the PDF', 'Try again'])
  test(`a signature that there is no room for anywhere is not left behind, until "${way}"`, async ({ browser }) => {
    const code = await linkTo(await lease())
    const page = await guest(browser)
    await fillable(page)
    await follow(page, code)
    await fills(page)
    await page.evaluate(() => Object.assign(window, { full: true }))
    const back = await away(page.context())
    await button(finishing(page), 'Finish and send back').click()
    await expect(unsure(page)).toContainText("Your signature is only in this window, and OpenInk can't tell if it was sent back. OpenInk couldn't reach the server that carries the links.")
    await expect(unsure(page)).toContainText("There wasn't room to save your signed PDF in OpenInk, so save it now and keep the file safe.")
    expect(await asksToStay(page)).toBe(true)
    if (way === 'Save the PDF') expect(await turnsIn(await saved(page, way))).toBe(1)
    else {
      await back()
      await button(page, way).click()
      await expect(sentBack(page)).toBeVisible()
      expect(await turnsIn(await opened(code))).toBe(1)
    }
    expect(await asksToStay(page)).toBe(false)
  })

test('the page can be loaded again at every step', async ({ browser }) => {
  const code = await linkTo(await lease())
  const page = await guest(browser)
  const look = await hold(page.context(), 'answer', 'GET')
  await follow(page, code)
  await look.there
  await page.reload() // while it opens
  await expect(intro(page, 'Bob')).toBeVisible()
  await page.reload() // opened
  await fills(page)
  await page.reload() // filled in, and about to finish
  await fills(page)
  const add = await hold(page.context(), 'question', 'PUT')
  await button(finishing(page), 'Finish and send back').click()
  await add.there
  await expect(page.getByRole('dialog', { name: 'Sending it back…' })).toBeVisible()
  expect(await sizesOf(code)).toHaveLength(1)
  await page.reload() // signed, and on its way
  await expect.poll(async () => (await sizesOf(code))!.length).toBe(2)
  await expect.poll(() => links(page)).toMatchObject([{ sent: 1 }]) // the answer has come too
  await page.reload() // sent back
  await expect(page.getByText('Everyone has signed. Sent back through the link.')).toBeVisible()
  expect(await turnsIn(await opened(code))).toBe(1)
})
