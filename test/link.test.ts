import { expect, it, vi } from 'vitest'
import { LIMITS } from '../server/src/limits'
import { endOf, keyOf, LINK_LIMITS, newCode, newOwner, readCode, readerOf, today } from '../src/lib/link/code'
import { SEAL, seal, unseal } from '../src/lib/link/seal'

it('makes a code that lasts 30 days and reads back', () => {
  const code = newCode()
  expect(code).toMatch(/^[\w-]{25}Q$/) // the version, so never a character that mail leaves out of a link
  expect(readCode(code)).toEqual({ secret: expect.any(Uint8Array), endDay: today() + 30 })
  expect(newCode()).not.toBe(code)
  expect(newOwner()).toMatch(/^[\w-]{43}$/)
  expect(endOf(0).toISOString()).toBe('1970-01-02T00:00:00.000Z')
})

it('takes nothing else for a code', () => {
  const code = newCode()
  for (const wrong of ['', code.slice(1), `${code}A`, `${code.slice(0, 25)}R`, `${code.slice(0, 25)}g`, `${code.slice(0, 25)}=`, ` ${code.slice(1)}`, `${code}\n`]) expect(readCode(wrong), wrong).toBeUndefined()
})

it('gives the same token and address for a code for good', async () => {
  // Worked out with Node's own hkdfSync, so a change here would break links that are out.
  const code = 'AAECAwQFBgcICQoLDA0OD1EuAQ'
  expect(readCode(code)).toEqual({ secret: Uint8Array.from({ length: 16 }, (_, at) => at), endDay: 20782 })
  const { reader, address } = await readerOf(code)
  const { createHash, hkdfSync } = await import('node:crypto')
  const token = Buffer.from(hkdfSync('sha256', Uint8Array.from({ length: 16 }, (_, at) => at), '', 'openink link 1 reader token 20782', 32)).toString('base64url')
  expect(reader).toBe(`20782.${token}`)
  expect(address).toBe(createHash('sha256').update(reader).digest('hex'))
  expect((await readerOf(newCode())).address).not.toBe(address)
})

it('seals with a key that the token doesn’t give away, the same for good', async () => {
  const { createDecipheriv, hkdfSync } = await import('node:crypto')
  const sealed = await seal(await keyOf('AAECAwQFBgcICQoLDA0OD1EuAQ'), 3, Uint8Array.of(1, 2, 3))
  const openWith = (label: string) => {
    const key = new Uint8Array(hkdfSync('sha256', Uint8Array.from({ length: 16 }, (_, at) => at), '', `openink link 1 ${label} 20782`, 32))
    const opening = createDecipheriv('aes-256-gcm', key, sealed.subarray(1, 13)).setAAD(Uint8Array.of(1, 3)).setAuthTag(sealed.subarray(-16))
    return [...opening.update(sealed.subarray(13, -16)), ...opening.final()]
  }
  expect(openWith('file key')).toEqual([1, 2, 3])
  expect(() => openWith('reader token')).toThrow()
})

it('opens only what was sealed, as the part it was sealed as', async () => {
  const code = newCode()
  const key = await keyOf(code)
  const bytes = crypto.getRandomValues(new Uint8Array(1000))
  const sealed = await seal(key, 1, bytes)
  expect(sealed.length).toBe(bytes.length + SEAL)
  expect(await unseal(await keyOf(code), 1, sealed)).toEqual(bytes)
  expect(await unseal(key, 2, sealed)).toBeUndefined()
  for (const part of [257, 1.5, -255]) await expect(unseal(key, part, sealed), String(part)).rejects.toThrow('not a part')
  expect(await unseal(await keyOf(newCode()), 1, sealed)).toBeUndefined()
  expect(await unseal(key, 1, sealed.slice(0, -1))).toBeUndefined()
  expect(await unseal(key, 1, new Uint8Array())).toBeUndefined()
  for (const at of [0, 1, 12, 13, sealed.length - 1]) {
    const changed = sealed.slice()
    changed[at] ^= 1
    expect(await unseal(key, 1, changed), String(at)).toBeUndefined()
  }
  expect(await seal(key, 1, bytes)).not.toEqual(sealed) // never the same nonce
})

it('knows the same limits as the server', () => {
  const { file, turn, envelope, parts, days } = LIMITS
  expect(LINK_LIMITS).toEqual({ file, turn, envelope, parts, days })
})

/** The courier's calls, with a server that says what it is told to. */
async function withServer(...answers: (Response | Error)[]) {
  vi.stubEnv('VITE_LINK_SERVER', 'https://links.example')
  vi.resetModules()
  const { actions } = await import('../src/lib/link/server')
  const calls: [string, RequestInit][] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push([url, init])
    const next = answers.shift()!
    if (next instanceof Error) throw next
    return next
  })
  return { actions, calls }
}
const says = (status: number, openink: string, more = {}) => Response.json({ openink, ...more }, { status })

it('takes only the server’s own word for anything', async () => {
  const code = newCode()
  const { actions } = await withServer(
    new Response('Not found', { status: 404 }),
    new Response('null', { status: 404 }),
    new Error('offline'),
    says(200, 'here', { sizes: [] }),
    says(200, 'here', { sizes: [100, 16 * 1024 * 1024 + 1] }),
    says(200, 'here', { sizes: ['100'] }),
    says(404, 'gone'),
    says(200, 'here', { sizes: [100, 200] }),
  )
  for (let i = 0; i < 6; i++) expect(await actions.look({ code })).toBe('away')
  expect(await actions.look({ code })).toBe('gone')
  expect(await actions.look({ code })).toEqual({ sizes: [100, 200] })
})

it('tells a link that the server refuses from one it never heard of', async () => {
  const { actions } = await withServer(says(404, 'gone'), new Response('Not found', { status: 404 }), new Error('offline'))
  const make = () => actions.make({ code: newCode(), owner: newOwner(), pdf: new Uint8Array(1) })
  expect([await make(), await make(), await make()]).toEqual(['gone', 'away', 'away'])
})

it('shows the server a token and a hash, never the code, the key or the owner', async () => {
  const [code, owner] = [newCode(), newOwner()]
  const pdf = new TextEncoder().encode('%PDF-1.7 the whole text of a contract')
  const { actions, calls } = await withServer(says(201, 'added'))
  expect(await actions.make({ code, owner, pdf })).toBe('made')
  const [url, { headers, body, credentials, redirect }] = calls[0]
  expect(url).toBe('https://links.example/v1/envelope')
  expect({ credentials, redirect }).toEqual({ credentials: 'omit', redirect: 'error' })
  const sent = JSON.stringify(headers) + Buffer.from(body as Uint8Array).toString('latin1')
  for (const secret of [code, code.slice(0, 20), owner, 'contract']) expect(sent).not.toContain(secret)
  expect(await unseal(await keyOf(code), 0, body as Uint8Array<ArrayBuffer>)).toEqual(pdf)
})

it('reads a part of the announced size only', async () => {
  const code = newCode()
  const sealed = await seal(await keyOf(code), 1, Uint8Array.of(1, 2, 3))
  const { actions } = await withServer(new Response(sealed), new Response(sealed), new Response(sealed), new Response(sealed), says(404, 'gone'), new Response(sealed, { status: 500 }))
  const read = (part: number, size: number) => actions.read({ code, part, size })
  expect(await read(1, sealed.length)).toEqual(Uint8Array.of(1, 2, 3))
  expect(await read(1, sealed.length - 1)).toBe('away')
  expect(await read(1, sealed.length + 1)).toBe('away')
  expect(await read(2, sealed.length)).toBe('broken')
  expect(await read(1, 9)).toBe('gone')
  expect(await read(1, sealed.length)).toBe('away')
})

it('waits when the server is busy, and gives up after a minute', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  const code = newCode()
  const { actions, calls } = await withServer(...Array.from({ length: 6 }, () => says(503, 'busy')))
  const adding = actions.add({ code, part: 1, bytes: Uint8Array.of(1) })
  while (calls.length < 1) await new Promise(setImmediate) // sealing first
  await vi.advanceTimersByTimeAsync(56_000)
  expect(calls).toHaveLength(5)
  await vi.advanceTimersByTimeAsync(1000)
  expect(calls).toHaveLength(6)
  expect(await adding).toBe('away')
  expect(new Set(calls.map(([, { body }]) => body)).size).toBe(1)
  vi.useRealTimers()
})

it('sends nothing but a token and an owner to stop a link', async () => {
  const { actions, calls } = await withServer(says(200, 'stopped'))
  const [code, owner] = [newCode(), newOwner()]
  const { reader } = await readerOf(code)
  for (const wrong of [{ reader: code, owner }, { reader: owner, owner: reader }, { reader, owner: code }]) expect(await actions.stop(wrong)).toBe('away')
  expect(calls).toHaveLength(0)
  expect(await actions.stop({ reader, owner })).toBe('stopped')
})

it('answers whoever waits when its frame loads again, and opens a new one', async () => {
  vi.stubEnv('VITE_LINK_SERVER', 'https://links.example')
  vi.resetModules()
  const { ask, HELLO } = await import('../src/lib/link/courier')
  const ports: MessagePort[] = []
  const frames: { onload?: () => void; remove: () => void }[] = []
  vi.stubGlobal('window', { location: { href: 'https://app.example/', origin: 'https://app.example' } })
  vi.stubGlobal('document', {
    body: { append() {} },
    createElement: () => {
      const frame = { remove: vi.fn(), contentWindow: { postMessage: (_: string, __: string, [port]: MessagePort[]) => (ports.push(port), port.postMessage(HELLO)) } }
      frames.push(frame)
      return frame
    },
  })
  const [code, asked] = [newCode(), vi.fn()]
  const first = ask('look', { code })
  frames[0].onload!()
  ports[0].onmessage = asked
  await vi.waitFor(() => expect(asked).toHaveBeenCalled())
  frames[0].onload!()
  expect(await first).toBe('away')
  expect(frames[0].remove).toHaveBeenCalled()
  const second = ask('look', { code })
  frames[1].onload!()
  ports[1].onmessage = ({ data }) => ports[1].postMessage({ id: data.id, answer: 'gone' })
  expect(await second).toBe('gone')
  for (const port of ports) port.close()
})
