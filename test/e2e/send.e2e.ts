import { readFileSync } from 'node:fs'
import { PDFDocument } from '@cantoo/pdf-lib'
import { expect, type BrowserContext, type Page, type Request, type Route } from '@playwright/test'
import { SERVER, take, test } from './window'

// Sending from Gmail or Outlook (BUILDPLAN §11, Phase 7), in the app as built. Google and Microsoft are stood in for
// here: what each one is asked for and given is what counts.

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send' // not /upload/, whose answer a page may not read
const OUTLOOK = 'https://graph.microsoft.com/v1.0/me/sendMail'
const TOKEN = 'https://login.microsoftonline.com/common/oauth2/v2.0/token'
const BACK = 'http://localhost:5198/send.html'
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type' }

let asked: URL[] // at a sign-in page
let given: Request[] // to a service that sends
let outside: string[] // every address elsewhere that anything went to
let answer: (route: Route) => Promise<void>
let state: (right: string) => string
const accepts = (status: number) => (route: Route) => route.fulfill({ status, headers: CORS, body: '{}' })

async function standIn(context: BrowserContext) {
  asked = []
  given = []
  outside = []
  answer = accepts(200)
  state = (right) => right
  await context.route(/^https?:\/\/(?!localhost:5198\/)/, async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    outside.push(url.origin + url.pathname)
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS })
    if (url.pathname.endsWith('/auth') || url.pathname.endsWith('/authorize')) {
      asked.push(url)
      const { redirect_uri, scope, state: sent } = Object.fromEntries(url.searchParams)
      const yes = url.host === 'accounts.google.com' ? { access_token: 'the-token', scope } : { code: 'the-code' }
      const link = (values: object, says: string) => `<a href="${redirect_uri}#${new URLSearchParams({ state: state(sent), ...values }).toString().replaceAll('&', '&amp;')}">${says}</a>`
      return route.fulfill({ contentType: 'text/html', body: `<title>Sign in</title>${link(yes, 'Allow')} ${link({ error: 'access_denied' }, 'Cancel')}` })
    }
    if (request.url() === TOKEN) {
      expect(Object.fromEntries(new URLSearchParams(request.postData()!))).toMatchObject({ client_id: 'test-microsoft', code: 'the-code', redirect_uri: BACK })
      return route.fulfill({ headers: CORS, json: { access_token: 'the-token', scope: 'Mail.Send' } })
    }
    given.push(request)
    return answer(route)
  })
}
test.beforeEach(({ context }) => standIn(context))

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

/** A request for Bob, made and ready to go. */
async function ready(page: Page, { title = 'Lease', email = 'bob@example.com', size = 0, by = 'Send the PDF instead' } = {}) {
  const doc = await PDFDocument.create()
  const { node } = doc.addPage([612, 792])
  const noise = Uint8Array.from({ length: size }, () => Math.random() * 256)
  if (size) node.newXObject('Big', doc.context.register(doc.context.stream(noise, { Type: 'XObject', Subtype: 'Image', Width: size / 3000, Height: 1000, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 })))
  await page.goto('/')
  await page.locator('input[type=file][accept*=pdf]').setInputFiles({ name: 'Lease.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save()) })
  await expect(button(page, 'Signature')).toBeEnabled()
  await button(page, 'Ask others to sign').click()
  await page.getByLabel('Name').fill('Bob')
  await page.getByLabel('Email').fill(email)
  await button(page, 'Next: place fields').click()
  await page.getByRole('region', { name: 'Fields for others' }).getByRole('button', { name: 'Checkbox', exact: true }).click()
  await page.getByRole('region', { name: 'Document' }).press('Enter')
  await expect(page.getByRole('button', { name: /^Bob · Checkbox/ })).toBeVisible()
  await page.waitForTimeout(350)
  await expect(page.getByText('Saved', { exact: true })).toBeAttached()
  await button(page, 'Send').click()
  const sending = page.getByRole('dialog', { name: 'Send for signing' })
  await sending.getByLabel('Document name').fill(title)
  await sending.getByLabel('Your name').fill('Zoe Ink')
  await button(page, by).click()
  await expect(page.getByRole('heading', { name: 'Now send it to Bob' })).toBeVisible()
}
async function press(page: Page, service: 'Gmail' | 'Outlook') {
  const opening = page.waitForEvent('popup')
  await button(page, `Send with ${service}`).click()
  const popup = await opening
  await expect(popup.getByRole('link', { name: 'Allow' })).toBeVisible()
  return popup
}
const allow = (popup: Page) => popup.getByRole('link', { name: 'Allow' }).click()
const heading = (popup: Page, name: string) => expect(popup.getByRole('heading', { name })).toBeVisible({ timeout: 15_000 }) // it waits 10 for the app
async function savedFile(page: Page) {
  const downloading = page.waitForEvent('download')
  await button(page, 'Save the PDF').click()
  const download = await downloading
  return { name: download.suggestedFilename(), bytes: readFileSync(await download.path()) }
}
async function onHome(page: Page, count: number) {
  await page.goto('/#/')
  await expect(page.getByRole('heading', { name: 'OpenInk' }).or(page.getByRole('main'))).not.toHaveCount(0)
  await expect(page.getByText(/Waiting for Bob/)).toHaveCount(count)
}

for (const worker of ['allow', 'block'] as const)
  test.describe(worker === 'allow' ? 'with the offline worker' : 'without a worker', () => {
    test.use({ serviceWorkers: worker })
    const incharge = (page: Page) => expect.poll(() => page.evaluate(() => !!navigator.serviceWorker?.controller)).toBe(worker === 'allow')

    test('Gmail gets the one message, with the PDF byte for byte', async ({ page }) => {
      const title = 'Mietvertrag “Süd”; filename="x.exe"'
      await ready(page, { title })
      await incharge(page)
      const popup = await press(page, 'Gmail')
      expect(asked[0].searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.send')
      expect(asked[0].searchParams.get('redirect_uri')).toBe(BACK)
      expect(asked[0].searchParams.get('state')).toMatch(/^[\w-]{43}$/)
      asked[0].searchParams.delete('state') // random letters, which now and then spell a name
      expect(asked[0].href).not.toMatch(/bob|zoe|miet/i)
      await expect(page.getByText('Choose your account in the window that opened.')).toBeVisible()
      await allow(popup)
      await heading(popup, 'Sent')
      expect(popup.url()).toBe(BACK) // the token is out of it
      await incharge(popup)
      await expect(page.getByText('Sent to bob@example.com.')).toBeVisible()
      await expect(button(page, 'Send with Gmail')).toBeDisabled()

      expect(given.map((request) => [request.method(), request.url()])).toEqual([['POST', GMAIL]])
      const headers = await given[0].allHeaders()
      expect(headers).toMatchObject({ authorization: 'Bearer the-token', 'content-type': 'application/json' })
      expect(headers).not.toHaveProperty('referer')
      expect(headers).not.toHaveProperty('cookie')
      const message = Buffer.from((given[0].postDataJSON() as { raw: string }).raw, 'base64url').toString()
      const [head] = message.split('\r\n\r\n')
      expect(head.match(/^To: .*$/gm)).toEqual(['To: bob@example.com'])
      expect([...head.matchAll(/=\?UTF-8\?B\?([^?]*)\?=/g)].map(([, one]) => Buffer.from(one, 'base64').toString()).join('')).toBe(`Please sign: ${title}`)
      const [words, file] = [...message.matchAll(/\r\n\r\n([A-Za-z0-9+/=\r\n]+)\r\n--/g)].map(([, one]) => Buffer.from(one, 'base64'))
      expect(words.toString()).toContain('Hi Bob')
      const saved = await savedFile(page)
      expect(file.equals(saved.bytes)).toBe(true)

      // Loaded again, it has nothing to send.
      await popup.reload()
      await heading(popup, 'Nothing to send')
      expect(given).toHaveLength(1)
      await button(page, 'Done').click()
      await onHome(page, 1)
    })

    test('Outlook gets the one message, with the PDF byte for byte', async ({ page }) => {
      await ready(page)
      await incharge(page)
      answer = accepts(202)
      const popup = await press(page, 'Outlook')
      expect(asked[0].searchParams.get('scope')).toBe('https://graph.microsoft.com/Mail.Send')
      await allow(popup)
      await heading(popup, 'Sent')
      await expect(page.getByText('Sent to bob@example.com.')).toBeVisible()
      expect(given.map((request) => [request.method(), request.url()])).toEqual([['POST', OUTLOOK]])
      expect(await given[0].allHeaders()).toMatchObject({ authorization: 'Bearer the-token', 'content-type': 'application/json' })
      const { message } = given[0].postDataJSON()
      expect(message.toRecipients).toEqual([{ emailAddress: { address: 'bob@example.com' } }])
      const saved = await savedFile(page)
      expect(message.attachments).toHaveLength(1)
      expect(message.attachments[0].name).toBe(saved.name)
      expect(Buffer.from(message.attachments[0].contentBytes, 'base64').equals(saved.bytes)).toBe(true)
    })

    test("the app's own page can't reach either service", async ({ page }) => {
      await page.goto('/')
      await incharge(page)
      const tries = await page.evaluate((all) => Promise.all(all.map((url) => fetch(url, { method: 'POST', body: 'a document' }).then(() => 'reached', () => 'refused'))), [GMAIL, OUTLOOK, TOKEN])
      expect(tries).toEqual(['refused', 'refused', 'refused'])
      expect(outside).toEqual([])
    })
  })

for (const service of ['Gmail', 'Outlook'] as const)
  test(`${service} gets the message with the link, and no file`, async ({ page, context }) => {
    await take()
    await context.route(`${SERVER}/**`, (route) => route.continue())
    await ready(page, { by: 'Make the link' })
    answer = accepts(service === 'Gmail' ? 200 : 202)
    const popup = await press(page, service)
    await allow(popup)
    await heading(popup, 'Sent')
    await expect(page.getByText('Sent to bob@example.com.')).toBeVisible()
    const said = given[0].postDataJSON() as { raw: string; message: { body: { content: string } } }
    const raw = service === 'Gmail' && Buffer.from(said.raw, 'base64url').toString()
    const words = raw ? Buffer.from(raw.split('\r\n\r\n')[1], 'base64').toString() : said.message.body.content
    expect(words).toMatch(/Hi Bob[^]*http:\/\/localhost:5198\/#\/sign\/[\w-]{26}\s/)
    if (raw) expect(raw).not.toMatch(/multipart|application\/pdf/)
    else expect(said.message).not.toHaveProperty('attachments')
    await button(page, 'Done').click()
    await onHome(page, 1)
  })

test.describe('were its policy ever lost', () => {
  test.use({ bypassCSP: true })
  test("the worker still keeps the app's page from both services", async ({ page }) => {
    await page.goto('/')
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true)
    const tries = await page.evaluate((all) => Promise.all(all.map((url) => fetch(url, { method: 'POST', body: 'a document' }).then(({ status }) => status, () => 'refused'))), [GMAIL, OUTLOOK, TOKEN])
    expect(tries.filter((one) => one === 200)).toEqual([])
    expect(outside).toEqual([])
  })
})

test('two copies of the window send one message', async ({ page, context }) => {
  await context.addInitScript(() => {
    const { setItem } = Storage.prototype
    Storage.prototype.setItem = function (key, value) {
      setItem.call(this, key, value)
      if (this === sessionStorage && key === 'openink-send') setItem.call(localStorage, 'copied', value)
    }
  })
  await ready(page)
  await page.evaluate(() => {
    const { arrayBuffer } = Blob.prototype
    Blob.prototype.arrayBuffer = async function () {
      await new Promise((done) => setTimeout(done, 1500)) // so both have asked by then
      return arrayBuffer.call(this)
    }
  })
  let finish = () => {}
  const finished = new Promise<void>((resolve) => (finish = resolve))
  answer = async (route) => {
    await finished
    await accepts(200)(route)
  }
  const popup = await press(page, 'Gmail')
  const link = (await popup.getByRole('link', { name: 'Allow' }).getAttribute('href'))!
  const copy = await context.newPage()
  await copy.goto('/privacy.html')
  await copy.evaluate(() => sessionStorage.setItem('openink-send', localStorage.getItem('copied')!))
  await Promise.all([allow(popup), copy.goto(link)])
  const windows = [popup, copy]
  const titles = () => Promise.all(windows.map((one) => one.title()))
  await expect.poll(async () => (await titles()).sort(), { timeout: 15_000 }).toEqual(['Not sent · OpenInk', 'Sending… · OpenInk'])
  await expect(page.getByText('Sending from Gmail.')).toBeVisible() // the other one's "not sent" isn't believed
  finish()
  await expect(page.getByText('Sent to bob@example.com.')).toBeVisible()
  expect(given).toHaveLength(1)
})

test("the app's page loaded again while it sends keeps the request on Home", async ({ page }) => {
  await ready(page)
  answer = () => new Promise(() => {})
  await allow(await press(page, 'Gmail'))
  await expect(page.getByText('Sending from Gmail.')).toBeVisible()
  const other = await page.context().newPage() // sees what is saved, which ends just after the app says it is sending
  await expect(async () => {
    await other.goto('about:blank')
    await onHome(other, 1)
  }).toPass()
  await page.reload()
  await onHome(page, 1)
})

test('nothing is sent when the person says no, or the answer is not to what was asked', async ({ page }) => {
  await ready(page)
  const no = await press(page, 'Gmail')
  await no.getByRole('link', { name: 'Cancel' }).click()
  await heading(no, 'Not sent')
  await expect(page.getByText('Nothing was sent.', { exact: true })).toBeVisible()
  state = () => 'another'
  const wrong = await press(page, 'Outlook')
  await allow(wrong)
  await heading(wrong, 'Not sent')
  await expect(page.getByText("Nothing was sent. Outlook didn't give OpenInk permission to send")).toBeVisible()
  expect(outside.filter((url) => !/auth(orize)?$/.test(url))).toEqual([])
  await button(page, 'Done').click()
  await onHome(page, 0)
})

test("another site's link asks nobody to sign in", async ({ page }) => {
  await page.goto('/send.html#service=gmail&id=anything')
  await heading(page, 'Nothing to send')
  expect(outside).toEqual([])
})

test('pressed again, only the last window can send', async ({ page }) => {
  await ready(page)
  const first = await press(page, 'Gmail')
  const second = await press(page, 'Gmail')
  await allow(first)
  await heading(first, 'Not sent')
  expect(given).toHaveLength(0)
  await allow(second)
  await heading(second, 'Sent')
  expect(given).toHaveLength(1)
  await expect(page.getByText('Sent to bob@example.com.')).toBeVisible()
})

test('a window closed at the sign-in page leaves the buttons, and closing the dialog calls it off', async ({ page }) => {
  await ready(page)
  await (await press(page, 'Gmail')).close()
  const popup = await press(page, 'Gmail')
  await button(page, 'Done').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await allow(popup)
  await heading(popup, 'Not sent')
  expect(given).toHaveLength(0)
  await onHome(page, 0)
})

test('a window closed while it sends may have sent it', async ({ page }) => {
  await ready(page)
  answer = () => new Promise(() => {}) // never says
  const popup = await press(page, 'Gmail')
  await allow(popup)
  await heading(popup, 'Sending…')
  await expect(page.getByText('Sending from Gmail.')).toBeVisible()
  await expect(button(page, 'Send with Outlook')).toBeDisabled()
  await popup.close({ runBeforeUnload: true })
  await expect(page.getByText('It may have been sent. Look in the Sent folder of your Gmail')).toBeVisible()
  await expect(button(page, 'Send with Gmail')).toBeEnabled()
  await button(page, 'Done').click()
  await onHome(page, 1)
})

test('a dialog closed while it sends puts the request on Home', async ({ page }) => {
  await ready(page)
  answer = () => new Promise(() => {})
  const popup = await press(page, 'Gmail')
  await allow(popup)
  await expect(page.getByText('Sending from Gmail.')).toBeVisible()
  await button(page, 'Done').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await onHome(page, 1)
})

for (const [how, answers, title, says, home] of [
  ['a refusal is not sent', accepts(403), 'Not sent', 'Gmail refused it, so nothing was sent.', 1],
  ['a fault there may have sent it', accepts(503), 'It may have been sent', 'It may have been sent.', 1],
  ['a broken connection may have sent it', (route: Route) => route.abort('connectionreset'), 'It may have been sent', 'It may have been sent.', 1],
] as const)
  test(`${how}, and it is tried once`, async ({ page }) => {
    await ready(page)
    answer = answers
    const popup = await press(page, 'Gmail')
    await allow(popup)
    await heading(popup, title)
    await expect(page.getByText(says)).toBeVisible()
    await expect(button(page, 'Send with Gmail')).toBeEnabled()
    expect(given).toHaveLength(1)
    await button(page, 'Done').click()
    await onHome(page, home)
  })

test('what a service has no room for, and who has no address, is said', async ({ page }) => {
  await ready(page, { size: 2_800_000 })
  await expect(page.getByText('This PDF is too big to send with Gmail from here.')).toBeVisible()
  await expect(button(page, 'Send with Gmail')).toHaveCount(0)
  await expect(button(page, 'Send with Outlook')).toBeEnabled()
  await ready(page, { email: '' })
  await expect(page.getByText("This request has no email address for Bob, so OpenInk can't send it for you.")).toBeVisible()
  await expect(button(page, 'Send with Gmail')).toHaveCount(0)
})

test('a window the browser blocks is said', async ({ page }) => {
  await ready(page)
  await page.evaluate(() => void (window.open = () => null))
  await button(page, 'Send with Gmail').click()
  await expect(page.getByText('Allow pop-ups for OpenInk')).toBeVisible()
})
