import { describe, expect, it } from 'vitest'
import { fromShown, type Paper, type Rect, upright } from '../src/lib/edit/geometry'
import type { Asked, Asking, Item } from '../src/lib/edit/items'
import { askFor, goesBack, inkFor, isSame, type AskProblem } from '../src/lib/request/ask'
import type { Manifest } from '../src/lib/request/layer'
import { writeManifest } from '../src/lib/request/manifest'

const ann: Asking = { id: 'p1', name: 'Ann', email: 'ann@example.com', ink: '#1a56db' }
const bob: Asking = { id: 'p2', name: 'Bob', email: '', ink: '#b4540a' }
const LETTER: Paper = { width: 612, height: 792, rotation: 0 }
const box = { view: [0, 0, 612, 792], userUnit: 1 }

let made = 0
const field = (personId: string, rect: Rect, over: Partial<Asked> = {}, pageId = 'one', paper = LETTER): Item => ({
  id: `item${++made}`,
  pageId,
  ...upright(rect, paper),
  type: 'ask',
  props: { personId, field: 'signature', required: true, ink: '#1a56db', ...over },
})
const at = (y: number): Rect => ({ x: 100, y, w: 150, h: 40 })
const good = () => ({
  title: 'Lease',
  sender: { name: 'Sam', email: 'sam@example.com' },
  people: [ann, bob],
  items: [field('p1', at(100)), field('p2', at(200))],
  pages: [{ pageId: 'one', box }],
})
const whyOf = (over: Partial<ReturnType<typeof good>>) => (askFor({ ...good(), ...over }) as AskProblem).why
const madeOf = (over: Partial<ReturnType<typeof good>> = {}) => {
  const request = askFor({ ...good(), ...over })
  expect(request).not.toHaveProperty('why')
  expect(() => writeManifest(request as Manifest)).not.toThrow()
  return request as Manifest
}

it('makes a request of what was placed, new each time', () => {
  const mine: Item = { id: 'mine', pageId: 'one', ...at(300), rotation: 0, type: 'check', props: { ink: '#1a1a1a' } }
  const items = [mine, ...good().items]
  const request = madeOf({ items })
  expect(request.people).toEqual([{ id: 'p1', name: 'Ann', email: 'ann@example.com' }, { id: 'p2', name: 'Bob', email: '' }]) // and no colours
  expect(request.fields).toEqual([
    { id: 'f1', personId: 'p1', type: 'signature', page: 0, rect: [100, 652, 250, 692], rotation: 0, required: true },
    { id: 'f2', personId: 'p2', type: 'signature', page: 0, rect: [100, 552, 250, 592], rotation: 0, required: true },
  ])
  expect(madeOf().id).not.toBe(request.id)
})

it('finds the place on a page that is turned, cropped or in larger units', () => {
  const pages = [
    { pageId: 'one', box },
    { pageId: 'two', box: { view: [30, 40, 330, 440], userUnit: 2 } },
  ]
  for (const rotation of [0, 90, 180, 270] as const) {
    const paper: Paper = rotation % 180 ? { width: 800, height: 600, rotation } : { width: 600, height: 800, rotation }
    const shown = { x: 20, y: 40, w: 100, h: 30 }
    const { fields } = madeOf({ pages, people: [ann], items: [field('p1', shown, {}, 'two', paper)] })
    const { x, y, w, h } = fromShown(shown, paper)
    expect(fields[0]).toMatchObject({ page: 1, rotation, rect: [30 + x / 2, 440 - (y + h) / 2, 30 + (x + w) / 2, 440 - y / 2] })
  }
})

it('lets only a text and a checkbox be left empty', () => {
  const items = (['signature', 'initials', 'date', 'name', 'text', 'checkbox'] as const).map((kind, n) => field('p1', at(50 * n), { field: kind, required: false }))
  expect(madeOf({ people: [ann], items }).fields.map(({ required }) => required)).toEqual([true, true, true, true, false, false])
})

it('takes out of names what would make a request that nobody can open', () => {
  const long = `${'a'.repeat(199)}😀` // cut in the middle of the last one
  const request = madeOf({ title: ' Le\u202ease\n', people: [{ ...ann, name: long }, bob] })
  expect(request.title).toBe('Lease')
  expect(request.people[0].name).toBe('a'.repeat(199))
})

describe('says what is in the way', () => {
  it.each<[AskProblem['why'], Partial<ReturnType<typeof good>>]>([
    ['nobody', { people: [], items: [] }],
    ['too-many-people', { people: Array.from({ length: 11 }, (_, n) => ({ ...ann, id: `p${n + 1}` })) }],
    ['no-title', { title: ' \u202e ' }],
    ['no-sender', { sender: { name: ' ', email: '' } }],
    ['no-name', { people: [{ ...ann, name: '  ' }, bob] }],
    ['no-fields', { items: [field('p1', at(100))] }],
    ['too-many-fields', { people: [ann], items: Array.from({ length: 101 }, (_, n) => field('p1', { x: (n % 20) * 10, y: n, w: 9, h: 9 })) }],
    ['overlap', { items: [field('p1', at(100)), field('p2', at(120))] }],
  ])('%s', (why, over) => expect(whyOf(over)).toBe(why))

  it.each<[string, Item]>([
    ['on a page that is not there', field('p1', at(300), {}, 'gone')],
    ['for somebody who is not on the list', field('p3', at(300))],
    ['partly off its page', field('p1', { x: 600, y: 300, w: 20, h: 20 })],
    ['too small to be one', field('p1', { x: 100, y: 300, w: 0.01, h: 20 })],
  ])('a field %s', (_, stray) => expect(askFor({ ...good(), items: [...good().items, stray] })).toEqual({ why: 'astray', ids: [stray.id] }))

  it('names the two that overlap, and lets them touch', () => {
    const items = [field('p1', at(100)), field('p2', at(200)), field('p2', at(230))]
    expect(askFor({ ...good(), items })).toEqual({ why: 'overlap', ids: [items[1].id, items[2].id] })
    madeOf({ items: [field('p1', at(100)), field('p2', at(140))] })
  })
})

it('gives each person a colour nobody has, while there are any', () => {
  const people: { ink: string }[] = []
  for (let at = 0; at < 10; at++) people.push({ ink: inkFor(people) })
  expect(new Set(people.map(({ ink }) => ink)).size).toBe(10)
  expect(inkFor(people.toSpliced(3, 1))).toBe(people[3].ink)
  expect(inkFor(people)).toBe(people[0].ink)
})

it('knows one person by their email, or by their name where one has none', () => {
  const who = (name: string, email = '') => ({ name, email })
  expect(isSame(who('Ann', 'ann@example.com'), who('Ann Lee', ' ANN@example.com'))).toBe(true)
  expect(isSame(who('Ann', 'ann@example.com'), who('Ann', 'other@example.com'))).toBe(false)
  expect(isSame(who('Ann '), who('ann', 'ann@example.com'))).toBe(true)
  expect(isSame(who(''), who(''))).toBe(false)
})

it.each([
  ['nobody has signed', false, ['bob', 'cid'], 0, {}],
  ['the first one signs', true, ['bob', 'cid'], 1, {}],
  ['the last one signs', true, ['bob', 'cid'], 2, {}],
  ['the link was made here', false, ['bob', 'cid'], 1, { owner: 'mine' }],
  ['the sender signs', false, ['bob', 'sam'], 2, {}],
  ['the sender had signed and then made the link', true, ['sam', 'bob'], 2, { first: 1 }],
  ['somebody else had signed and then made the link', false, ['bob', 'cid'], 2, { first: 1 }],
] as const)('when %s, a signature goes back through the link: %s', (_, goes, people, done, over) => {
  const who = (name: string) => ({ id: name, name, email: `${name}@example.com` })
  const manifest = { version: 1 as const, id: 'one', title: 'Lease', createdAt: '2026-12-28T01:02:03.000Z', sender: who('sam'), people: people.map(who), fields: [] }
  const link = { address: 'a', requestId: 'one', endDay: 99_999, code: 'c', reader: 'r', digest: 'd', first: 0, sent: 0, at: 1, state: 'live' as const }
  expect(goesBack({ ...link, ...over }, manifest, done)).toBe(goes)
})
