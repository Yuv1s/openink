import { expect, it, vi } from 'vitest'
import type { Manifest } from '../src/lib/request/layer'
import { cleaned, readManifest, writeManifest } from '../src/lib/request/manifest'

const ann = { name: 'Ann Example', email: 'ann@example.com' }
const field = (at: number, personId = 'p1') => ({
  id: `f${at}`,
  personId,
  type: 'text' as const,
  page: Math.floor(at / 50),
  rect: [10, 10 + (at % 50) * 12, 60.125, 20 + (at % 50) * 12] as [number, number, number, number],
  rotation: 0 as const,
  required: false,
})
const good: Manifest = {
  version: 1,
  id: '0123456789abcdef0123456789abcdef',
  title: 'Lease – 契約 👩‍💻',
  createdAt: '2026-12-28T00:00:00.000Z',
  sender: ann,
  people: [{ id: 'p1', ...ann }, { id: 'p2', name: 'Bob', email: '' }],
  fields: [field(0), field(1, 'p2'), { ...field(2), type: 'signature', required: true }],
}
const people = (count: number) => Array.from({ length: count }, (_, at) => ({ id: `p${at + 1}`, ...ann }))
const text = JSON.stringify(good)
const bytes = (json: string) => new TextEncoder().encode(json)

it('reads back what it wrote', () => {
  expect(readManifest(writeManifest(good))).toEqual(good)
  expect(writeManifest({ ...good, extra: 1 } as Manifest)).toEqual(writeManifest(good)) // only what a request has
})

it('takes the most of everything, and not one more', () => {
  const most = (count: number) => ({ ...good, fields: Array.from({ length: count }, (_, at) => field(at)) })
  for (const [under, over] of [
    [{ ...good, people: people(10) }, { ...good, people: people(11) }],
    [most(100), most(101)],
    [{ ...good, fields: [{ ...field(0), rect: [0, 0, 0.1, 10] }] }, { ...good, fields: [{ ...field(0), rect: [0, 0, 0.099, 10] }] }],
    [{ ...good, fields: [{ ...field(0), rect: [0, 0, 100_000, 10] }] }, { ...good, fields: [{ ...field(0), rect: [0, 0, 100_000.001, 10] }] }],
    [{ ...good, title: 'a'.repeat(200) }, { ...good, title: 'a'.repeat(201) }],
    [{ ...good, sender: { ...ann, name: 'a'.repeat(200) } }, { ...good, sender: { ...ann, name: 'a'.repeat(201) } }],
  ] as [Manifest, Manifest][]) {
    expect(readManifest(writeManifest(under))).toEqual(under)
    expect(() => writeManifest(over)).toThrow()
    expect(() => readManifest(bytes(JSON.stringify(over)))).toThrow()
  }
  const parse = vi.spyOn(JSON, 'parse')
  expect(() => readManifest(bytes(text + ' '.repeat(256 * 1024)))).toThrow()
  expect(parse).not.toHaveBeenCalled() // too much to even look at
  parse.mockRestore()
})

it.each<[string, (json: string) => string]>([
  ['another version', (json) => json.replace('"version":1', '"version":2')],
  ['a key it does not know', (json) => json.replace('"title"', '"note":"x","title"')],
  ['a key in a person', (json) => json.replace('{"id":"p1"', '{"admin":true,"id":"p1"')],
  ['a key twice', (json) => json.replace('"title"', '"title":"Another","title"')],
  ['another order', (json) => json.replace(/("title":"[^"]*"),("createdAt":"[^"]*")/, '$2,$1')],
  ['a space', (json) => json.replace(',', ', ')],
  ['a letter written as a code', (json) => json.replace('Lease', '\\u004cease')],
  ['a number written another way', (json) => json.replace('60.125', '60.1250')],
  ['a missing part', (json) => json.replace(/"sender":\{[^}]*\},/, '')],
  ['__proto__', (json) => json.replace('"title"', '"__proto__":{"version":1},"title"')],
  ['a list for an object', () => '[]'],
  ['nothing', () => 'null'],
  ['half of it', (json) => json.slice(0, 80)],
  ['a mark before it', (json) => `\ufeff${json}`],
  ['an ID that could leave its place in the file', (json) => json.replaceAll('"p1"', '"p1)/V(x"')],
  ['the same person twice', (json) => json.replaceAll('"p2"', '"p1"')],
  ['the same field twice', (json) => json.replace('"f1"', '"f0"')],
  ['a field of nobody', (json) => json.replace('"personId":"p2"', '"personId":"p3"')],
  ['a kind it does not know', (json) => json.replace('"type":"text"', '"type":"button"')],
  ['fields over each other', (json) => json.replace('[10,22,60.125,32]', '[10,12,60.125,32]')],
  ['a field without a size', (json) => json.replace('[10,22,60.125,32]', '[10,22,10,32]')],
  ['a field turned over', (json) => json.replace('[10,22,60.125,32]', '[60.125,22,10,32]')],
  ['a field too far away', (json) => json.replace('[10,22,60.125,32]', '[10,22,1e9,32]')],
  ['a page before the first', (json) => json.replace('"page":0', '"page":-1')],
  ['half a turn', (json) => json.replace('"rotation":0', '"rotation":45')],
  ['a signature nobody needs to give', (json) => json.replace('"required":true', '"required":false')],
  ['text that turns around', (json) => json.replace('Lease', 'Lea\u202ese')],
  ['a line break in a name', (json) => json.replace('Bob', 'B\\nob')],
  ['no name', (json) => json.replace('Bob', ' ')],
  ['a day that is not there', (json) => json.replace('2026-12-28', '2026-13-28')],
])('refuses %s', (_, change) => {
  const changed = change(text)
  expect(changed).not.toBe(text)
  expect(() => readManifest(bytes(changed))).toThrow()
})

it('takes out of text only what does not belong in it', () => {
  expect(cleaned('A\u0000\u202e 契約\n👩‍💻\ud800')).toBe('A 契約👩‍💻')
  expect(cleaned('one\r\ntwo', true)).toBe('one\ntwo')
})
