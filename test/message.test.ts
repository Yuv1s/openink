import { describe, expect, it } from 'vitest'
import { codeOf, draftOf, isOneAddress, messageFor } from '../src/lib/request/message'

const asks = { title: 'Lease', sender: 'Ann Lee', to: 'Bob', code: 'ABCD-EFGH-JKMN', app: 'https://example.com/app/' }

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
  it('stays short enough for Windows with the longest title in any script', () => {
    const link = draftOf(messageFor({ ...asks, title: '契'.repeat(200) }), { email: 'bob@example.com' })
    expect(link.length).toBeLessThan(2000)
  })
})
