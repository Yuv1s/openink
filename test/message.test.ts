import { describe, expect, it } from 'vitest'
import { bothNamed, codeOf, declineFor, draftOf, isOneAddress, messageFor, namedOtherwise, returnFor } from '../src/lib/request/message'

const asks = { title: 'Lease', sender: 'Ann Lee', to: 'Bob', code: 'ABCD-EFGH-JKMN', app: 'https://example.com/app/' }
const link = `https://yuv1s.github.io/openink/#/sign/${'aB3-_'.repeat(5)}A`

it('says whom a certificate names only where that is not who was asked', () => {
  const bob = { name: 'Bob', email: 'bob@example.com' }
  for (const signer of [undefined, bob, { name: ' bob', email: 'BOB@example.com' }, { name: 'Bob', email: '' }]) expect(namedOtherwise(bob, signer)).toBe('')
  expect(namedOtherwise(bob, { ...bob, name: 'Mallory' })).toBe('certificate says “Mallory” (bob@example.com).')
  expect(namedOtherwise(bob, { ...bob, email: 'bob@example.org' })).toBe('certificate says “Bob” (bob@example.org).')
  expect(namedOtherwise(bob, { name: '', email: '' })).toBe('certificate says “no name”.')
})

it('names who signed each of two copies where both are known, with nothing in a name that turns the text around', () => {
  const bob = { name: 'Bob\u202e', email: 'bob@example.com' }
  for (const one of [{}, { here: bob }, { there: bob }]) expect(bothNamed(one)).toBe('')
  expect(bothNamed({ here: { name: '', email: '' }, there: bob })).toBe(' The signature in the link is by “Bob\ufffd” (bob@example.com), and the one here by “no name”.')
})

describe('the check code', () => {
  it('is the first 60 bits of the SHA-256, in letters that are not misread', async () => {
    // SHA-256 of "abc" begins ba7816bf 8f01cfea, in fives: 10111 01001 11100 00001 01101 01111 11100 01111 00000 00111 00111 11110
    expect(await codeOf(new TextEncoder().encode('abc'))).toBe('Q9W1-DFWF-077Y')
  })
  it('differs when one byte does', async () => {
    expect(await codeOf(new Uint8Array([1]))).not.toBe(await codeOf(new Uint8Array([2])))
  })
})

describe('an address', () => {
  it.each(['bob@example.com', "o'neil+work@mail.example.co.uk"])('%s goes into a draft', (email) => {
    expect(isOneAddress(email)).toBe(true)
    expect(new URL(draftOf(messageFor(asks), { email })).pathname).toContain('@')
  })
  it.each(['', 'bob', 'a@example.com,b@example.com', 'a@example.com;b@example.com', 'a@example.com?cc=b@example.com', 'a@example.com&bcc=b@example.com', 'Bob <b@example.com>', 'b@example.com\r\nBcc: c@example.com', 'a@b@example.com', 'bob@example'])(
    '%j does not',
    (email) => {
      expect(isOneAddress(email)).toBe(false)
      expect(draftOf(messageFor(asks), { email })).toMatch(/^mailto:\?subject=/)
    },
  )
})

describe('the draft', () => {
  it('says who asks, for what, where to go and the code, and that is all a mail app finds in it', () => {
    const link = new URL(draftOf(messageFor({ ...asks, title: 'A&bcc=x@example.com #1 ünï' }), { email: 'b&b@example.com' }))
    expect([...link.searchParams.keys()]).toEqual(['subject', 'body'])
    expect(link.hash).toBe('')
    expect(link.searchParams.get('subject')).toBe('Please sign: A&bcc=x@example.com #1 ünï')
    const body = link.searchParams.get('body')!
    for (const part of ['Hi Bob,', 'Ann Lee asks you to sign', asks.app, asks.code]) expect(body).toContain(part)
    expect(body).not.toMatch(/[^\r]\n/)
  })
  it.each(['契', '😀', '%', 'x'])('stays short enough for Windows with the longest title and names, all %s', (letter) => {
    const long = letter.repeat(200 / letter.length)
    const email = { email: `${'b'.repeat(184)}@example.com` }
    const said = { ...asks, title: long, sender: long, to: long, again: true }
    for (const message of [messageFor(said), messageFor({ ...said, link }), returnFor(said), returnFor({ ...said, link }), declineFor({ title: long, sender: long, from: long, reason: 'No.' })]) {
      expect(draftOf(message, email).length).toBeLessThan(2000)
      expect(message.body).toContain('…')
    }
  })
  it('leaves a title and names that fit as they are', () => {
    const said = { ...asks, title: 'x'.repeat(60), sender: 'Zoë Ink', to: '署名' }
    for (const part of [said.title, said.sender, said.to]) expect(messageFor(said).body).toContain(part)
  })
})

describe('with a link', () => {
  it('says to open it, fill in the fields and press Finish, with the code and not a word of a file to save', () => {
    const { subject, body } = messageFor({ ...asks, link })
    expect(subject).toBe('Please sign: Lease')
    for (const part of ['Hi Bob,', 'Ann Lee asks you to sign “Lease”.', `\n${link}\n`, 'Fill in the fields', 'Press Finish', 'free', 'no account', asks.code]) expect(body).toContain(part)
    expect(body).not.toMatch(/PDF|attach/)
  })
  it('reminds with the same words', () => {
    expect(messageFor({ ...asks, link, again: true })).toEqual({ ...messageFor({ ...asks, link }), subject: 'Reminder, please sign: Lease' })
  })
  it('gives the sender the signed PDF at the end', () => {
    const { subject, body } = returnFor({ ...asks, link })
    expect(subject).toBe('Signed: Lease')
    for (const part of ['Hi Ann Lee,', 'Everyone has signed “Lease”.', `\n${link}\n`, asks.code]) expect(body).toContain(part)
    expect(body).not.toContain('attached')
  })
  it('keeps the link whole in a draft', () => {
    const draft = new URL(draftOf(messageFor({ ...asks, link }), { email: 'bob@example.com' }))
    expect(draft.hash).toBe('')
    expect(draft.searchParams.get('body')).toContain(`\r\n${link}\r\n`)
  })
})

describe('what goes back to the sender', () => {
  it('says that everyone has signed, with the code', () => {
    const { subject, body } = returnFor(asks)
    expect(subject).toBe('Signed: Lease')
    for (const part of ['Hi Ann Lee,', 'Everyone has signed', asks.app, asks.code]) expect(body).toContain(part)
  })
  it('says who will not sign, and why only if they said so', () => {
    const declined = { title: 'Lease', sender: 'Ann Lee', from: 'Bob' }
    expect(declineFor({ ...declined, reason: ' The rent is wrong. ' })).toEqual({ subject: 'Not signed: Lease', body: "Hi Ann Lee,\n\nI won't sign “Lease”.\n\nWhy: The rent is wrong.\n\nBob" })
    expect(declineFor({ ...declined, reason: ' ' }).body).toBe("Hi Ann Lee,\n\nI won't sign “Lease”.\n\nBob")
  })
  it('stays short enough for Windows with the longest reason', () => {
    expect(draftOf(declineFor({ title: 'x'.repeat(200), sender: 'Ann', from: 'Bob', reason: '&'.repeat(200) }), { email: 'ann@example.com' }).length).toBeLessThan(2000)
  })
})
