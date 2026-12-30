import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asMime, LONGEST, SERVICES, sendIt, type Mail } from '../src/lib/send/mail'
import { ask, leaveFrom, signInUrl } from '../src/lib/send/signIn'
import { CHANNEL, openSending, type FromApp } from '../src/lib/send/window'

const pdf = Uint8Array.from({ length: 5000 }, (_, at) => at % 256)
const mail: Mail = { to: 'bob@example.com', subject: 'Please sign: Lease', body: 'Hi Bob,\n\nPlease sign.', name: 'Lease - to sign.pdf', pdf }
const withLink = { to: mail.to, subject: '署名: Lease', body: 'Hi Bob,\n\nOpen this: https://example.com/#/sign/x' }
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const plain = (base64: string) => new Uint8Array(Buffer.from(base64, 'base64'))

/** Read as a mail program would: the headers, and each part with its own. */
function read(message: string) {
  const [head, ...rest] = message.split('\r\n\r\n')
  const boundary = /boundary="([^"]+)"/.exec(head)![1]
  const parts = rest.join('\r\n\r\n').split(`--${boundary}`).slice(1, -1)
  return { head: head.split('\r\n'), parts: parts.map((part) => ({ head: part.trim().split('\r\n\r\n')[0], body: plain(part.trim().split('\r\n\r\n')[1]) })) }
}
const word = (header: string) => [...header.matchAll(/=\?UTF-8\?B\?([^?]*)\?=/g)].map(([, base64]) => text(plain(base64))).join('')

describe('the message for Gmail', () => {
  it('goes to one address, with the words and the PDF byte for byte', () => {
    const { head, parts } = read(text(asMime(mail)))
    expect(head.filter((line) => line.startsWith('To:'))).toEqual(['To: bob@example.com'])
    expect(word(head.join(''))).toBe(mail.subject)
    expect(parts).toHaveLength(2)
    expect(text(parts[0].body)).toBe('Hi Bob,\r\n\r\nPlease sign.')
    expect(parts[1].head).toContain('application/pdf')
    expect(parts[1].body).toEqual(pdf)
  })
  it('keeps every line within what mail allows', () => {
    const long = text(asMime({ ...mail, subject: '署名'.repeat(80), name: `${'署'.repeat(200)}.pdf` }))
    for (const line of long.split('\r\n')) expect(line.length).toBeLessThanOrEqual(998)
    const pieces = [...long.matchAll(/^ filename\*(\d+)\*=([^;\s]*)/gm)]
    expect(pieces.map(([, at]) => Number(at))).toEqual(pieces.map((_, at) => at))
    expect(pieces.map(([, , piece]) => piece).join('')).toBe(`UTF-8''${'%e7%bd%b2'.repeat(200)}%2e%70%64%66`)
    expect(word(read(long).head.join(''))).toBe('署名'.repeat(80))
  })
  it.each(['x\r\nBcc: eve@example.com', 'x\nBcc: eve@example.com', 'x"; filename="y', '=?UTF-8?B?QQ==?=', '\u2028Bcc: eve@example.com'])('%j in a title or a file name adds nothing', (hostile) => {
    const message = text(asMime({ ...mail, subject: hostile, name: `${hostile}.pdf` }))
    expect(message).not.toMatch(/^bcc/im)
    const { head, parts } = read(message)
    expect(word(head.join(''))).toBe(hostile)
    expect(head.map((line) => line.split(':')[0]).filter((name) => /^\S/.test(name))).toEqual(['To', 'Subject', 'MIME-Version', 'Content-Type'])
    expect(parts).toHaveLength(2)
    expect(parts[1].body).toEqual(pdf)
  })
  it.each(['', 'bob', 'a@example.com,b@example.com', 'b@example.com\r\nBcc: c@example.com'])('is not made for %j', (to) => {
    expect(() => asMime({ ...mail, to })).toThrow()
    expect(() => asMime({ ...withLink, to })).toThrow()
  })
  it('is only the words when a link goes in place of the PDF', () => {
    const [head, body, ...rest] = text(asMime(withLink)).split('\r\n\r\n')
    expect(head.split('\r\n').map((line) => line.split(':')[0])).toEqual(['To', 'Subject', 'MIME-Version', 'Content-Type', 'Content-Transfer-Encoding'])
    expect(word(head)).toBe(withLink.subject)
    expect(head).toContain('Content-Type: text/plain; charset=UTF-8')
    expect(text(plain(body))).toBe('Hi Bob,\r\n\r\nOpen this: https://example.com/#/sign/x')
    expect(rest).toEqual([])
  })
})

const answers = (status: number) => vi.fn<typeof fetch>(async () => new Response(null, { status }))

describe('sending', () => {
  it('gives Gmail the message, with the token in a header and nothing in the address', async () => {
    const fetches = answers(200)
    expect(await sendIt('gmail', 'secret-token', mail, fetches)).toBe('sent')
    const [url, init] = fetches.mock.calls[0]
    expect(url).toBe('https://gmail.googleapis.com/gmail/v1/users/me/messages/send')
    expect(init).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer secret-token', 'Content-Type': 'application/json' }, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' })
    const { head, parts } = read(Buffer.from(JSON.parse(init!.body as string).raw, 'base64url').toString())
    expect(head).toContain('To: bob@example.com')
    expect(parts[1].body).toEqual(pdf)
  })
  it.each(['~~~', '~~~~', '~~~~~'])('writes the message for Gmail in letters it takes, and within 5 MB at its biggest (%s)', async (who) => {
    const fetches = answers(200)
    // In ordinary base64 the ~ comes out as a +, and the ? of an encoded subject as a /, wherever the address leaves them.
    await sendIt('gmail', 't', { ...mail, to: `${who}@example.com`, subject: '署'.repeat(200), name: `${'署'.repeat(200)}.pdf`, pdf: new Uint8Array(SERVICES.gmail.most) }, fetches)
    const body = fetches.mock.calls[0][1]!.body as string
    expect(/^[\w-]+=*$/.test(JSON.parse(body).raw)).toBe(true)
    expect(body.length).toBeLessThan(5_000_000)
  })
  it('gives Outlook one recipient, the words and the PDF', async () => {
    const fetches = answers(202)
    expect(await sendIt('outlook', 'secret-token', mail, fetches)).toBe('sent')
    const [url, init] = fetches.mock.calls[0]
    expect(url).toBe('https://graph.microsoft.com/v1.0/me/sendMail')
    const { message, ...rest } = JSON.parse(init!.body as string)
    expect(rest).toEqual({})
    expect(message).toMatchObject({ subject: mail.subject, body: { contentType: 'Text', content: mail.body }, toRecipients: [{ emailAddress: { address: mail.to } }] })
    expect(message.attachments).toHaveLength(1)
    expect(message.attachments[0]).toMatchObject({ '@odata.type': '#microsoft.graph.fileAttachment', name: mail.name, contentType: 'application/pdf' })
    expect(plain(message.attachments[0].contentBytes)).toEqual(pdf)
  })
  it('gives Outlook no attachment with a link', async () => {
    const fetches = answers(202)
    expect(await sendIt('outlook', 't', withLink, fetches)).toBe('sent')
    expect(JSON.parse(fetches.mock.calls[0][1]!.body as string).message).toEqual({
      subject: withLink.subject,
      body: { contentType: 'Text', content: withLink.body },
      toRecipients: [{ emailAddress: { address: withLink.to } }],
    })
  })
  it.each([400, 401, 403, 413, 429])('%i means it was not sent', async (status) => {
    expect(await sendIt('gmail', 't', mail, answers(status))).toBe('refused')
  })
  it.each([408, 500, 502, 503, 504])('%i does not say whether it was sent', async (status) => {
    expect(await sendIt('outlook', 't', mail, answers(status))).toBe('unclear')
  })
  it('a broken connection does not either, and nothing is tried again', async () => {
    const fetches = vi.fn<typeof fetch>(async () => Promise.reject(new TypeError('Failed to fetch')))
    expect(await sendIt('gmail', 't', mail, fetches)).toBe('unclear')
    expect(fetches).toHaveBeenCalledTimes(1)
  })
  it('is stopped when it takes too long, before the app gives up on it', async () => {
    const stop = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(stop.signal)
    const fetches: typeof fetch = (_, init) => new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(new DOMException('', 'TimeoutError'))))
    const sending = sendIt('gmail', 't', mail, fetches)
    expect(timeout).toHaveBeenCalledWith(LONGEST)
    stop.abort()
    expect(await sending).toBe('unclear')
    timeout.mockRestore()
  })
  it.each(['gmail', 'outlook'] as const)('%s gets nothing that is too big or for no plain address', async (service) => {
    const fetches = answers(200)
    await expect(sendIt(service, 't', { ...mail, pdf: new Uint8Array(SERVICES[service].most + 1) }, fetches)).rejects.toThrow()
    await expect(sendIt(service, 't', { ...mail, to: 'a@example.com,b@example.com' }, fetches)).rejects.toThrow()
    expect(fetches).not.toHaveBeenCalled()
  })
})

const clients = { gmail: 'google-client', outlook: 'microsoft-client' }
const back = 'https://example.com/app/send.html'
const json = (body: unknown, status = 200) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }))

describe('asking for leave to send', () => {
  it('asks Google only to send, and says nothing about the message', async () => {
    const asked = ask('gmail', 'the-id')
    const url = new URL(await signInUrl(asked, clients, back))
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'google-client',
      redirect_uri: back,
      state: asked.state,
      prompt: 'select_account',
      response_type: 'token',
      scope: 'https://www.googleapis.com/auth/gmail.send',
    })
  })
  it('asks Microsoft only to send, with a challenge that the verifier answers', async () => {
    const asked = ask('outlook', 'the-id')
    const url = new URL(await signInUrl(asked, clients, back))
    expect(url.origin + url.pathname).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/authorize')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'microsoft-client',
      redirect_uri: back,
      state: asked.state,
      prompt: 'select_account',
      response_type: 'code',
      response_mode: 'fragment',
      scope: 'https://graph.microsoft.com/Mail.Send',
      code_challenge: createHash('sha256').update(asked.verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })
  })
  it('never uses the same state or verifier twice', () => {
    const all = Array.from({ length: 50 }, () => ask('outlook', 'the-id')).flatMap(({ state, verifier }) => [state, verifier])
    expect(new Set(all).size).toBe(100)
    for (const one of all) expect(one).toMatch(/^[\w-]{43}$/)
  })
})

describe('the answer', () => {
  const google = ask('gmail', 'a')
  const microsoft = ask('outlook', 'b')
  const send = 'https://www.googleapis.com/auth/gmail.send'
  const from = (values: Record<string, string>) => `#${new URLSearchParams(values)}`
  it('gives the token Google sent', async () => {
    expect(await leaveFrom(from({ state: google.state, access_token: 'ya29.x', scope: send }), google, clients, back)).toEqual({ token: 'ya29.x' })
  })
  it.each([
    ['another state', { state: 'other', access_token: 'x', scope: send }, 'failed'],
    ['no state', { access_token: 'x', scope: send }, 'failed'],
    ['no leave to send', { state: google.state, access_token: 'x', scope: 'openid' }, 'failed'],
    ['no token', { state: google.state, scope: send }, 'failed'],
    ['a token that would break a header', { state: google.state, access_token: 'x\r\ny', scope: send }, 'failed'],
    ['a no', { state: google.state, error: 'access_denied' }, 'stopped'],
    ['a fault', { state: google.state, error: 'server_error' }, 'failed'],
    ['a no to something else', { state: 'other', error: 'access_denied' }, 'failed'],
  ])('with %s sends nothing', async (_, values, leave) => {
    expect(await leaveFrom(from(values as unknown as Record<string, string>), google, clients, back)).toBe(leave)
  })
  it('trades the code in at Microsoft, with the verifier', async () => {
    const fetches = json({ access_token: 'ey.x', scope: 'mail.send' })
    expect(await leaveFrom(from({ state: microsoft.state, code: 'the-code' }), microsoft, clients, back, fetches)).toEqual({ token: 'ey.x' })
    const [url, init] = fetches.mock.calls[0]
    expect(url).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/token')
    expect(Object.fromEntries(init!.body as URLSearchParams)).toMatchObject({ client_id: 'microsoft-client', code: 'the-code', code_verifier: microsoft.verifier, redirect_uri: back })
  })
  it('asks Microsoft nothing when the state is another', async () => {
    const fetches = json({})
    expect(await leaveFrom(from({ state: 'other', code: 'the-code' }), microsoft, clients, back, fetches)).toBe('failed')
    expect(fetches).not.toHaveBeenCalled()
  })
  it.each([json({ error: 'invalid_grant' }, 400), json({ scope: 'Mail.Send' }), json({ access_token: 'x' }), json([]), vi.fn<typeof fetch>(async () => new Response('<html>')), vi.fn<typeof fetch>(async () => Promise.reject(new TypeError()))])(
    'sends nothing when Microsoft gives no token to send with',
    async (fetches) => {
      expect(await leaveFrom(from({ state: microsoft.state, code: 'c' }), microsoft, clients, back, fetches)).toBe('failed')
    },
  )
})

describe("the app's side", () => {
  let page: BroadcastChannel
  let id: string
  let heard: FromApp[]
  const handed = vi.fn()
  const ended = vi.fn()
  const says = (name: string, more: object) => page.postMessage({ id, page: name, ...more })
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    vi.stubGlobal('window', { location: { href: 'http://localhost/' }, open: (url: URL) => ((id = new URLSearchParams(url.hash.slice(1)).get('id')!), {}) })
    page = new BroadcastChannel(CHANNEL)
    heard = []
    page.onmessage = ({ data }: MessageEvent<FromApp>) => void heard.push(data)
    openSending('gmail', { ...mail, pdf: new Blob([pdf]) }, handed, ended)
  })
  afterEach(() => {
    page.close()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('tells a window it opened that it is waiting, without the message, and no other', async () => {
    page.postMessage({ id: 'a stranger', page: 'one', says: 'opened' })
    says('two', { says: 'opened' })
    await vi.waitFor(() => expect(heard).toHaveLength(1))
    expect(heard).toEqual([{ id, page: 'two' }])
    expect(handed).not.toHaveBeenCalled()
  })
  it('gives the message to one page, and listens only to that one after', async () => {
    says('one', { says: 'ready' })
    says('two', { says: 'ready' })
    await vi.waitFor(() => expect(heard).toHaveLength(1))
    const other = heard[0].page === 'one' ? 'two' : 'one'
    expect(heard[0].mail).toEqual(mail)
    says(other, { says: 'ended', how: 'failed' })
    says(heard[0].page, { says: 'ended', how: 'sent' })
    await vi.waitFor(() => expect(ended).toHaveBeenCalled())
    expect(ended.mock.calls).toEqual([['sent']])
    expect(handed).toHaveBeenCalledTimes(1)
    expect(heard).toHaveLength(1)
  })
  it('gives a message with a link without a PDF', async () => {
    openSending('gmail', withLink, handed, ended)
    says('one', { says: 'ready' })
    await vi.waitFor(() => expect(heard).toHaveLength(1))
    expect(heard[0].mail).toEqual(withLink)
  })
  it("can't tell, once a window has said nothing for too long", async () => {
    says('one', { says: 'ready' })
    await vi.waitFor(() => expect(heard).toHaveLength(1))
    vi.advanceTimersByTime(LONGEST) // when the page stops trying
    expect(ended).not.toHaveBeenCalled()
    vi.advanceTimersByTime(60_000)
    expect(ended.mock.calls).toEqual([['unclear']])
  })
})
