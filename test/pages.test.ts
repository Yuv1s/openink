import { describe, expect, it } from 'vitest'
import { applyPatches, invertPatches, type Item } from '../src/lib/edit/items'
import { addBlank, addPages, deletePage, MOST_PAGES, movePage, partsOf, samePages, sourcesOf, turnPage, type PageChange } from '../src/lib/edit/pages'
import type { PageRecord } from '../src/lib/store'

const own = (sourceIndex: number, rotation: PageRecord['rotation'] = 0): PageRecord => ({ pageId: `p${sourceIndex + 1}`, sourceId: 's', sourceIndex, rotation })
const file = (pageCount: number, id = 's') => ({ id, pageCount })
const pages = [own(0), own(1), own(2)]
const item = (id: string, pageId: string) => ({ id, pageId }) as Item
const items = [item('a', 'p2'), item('b', 'p1'), item('c', 'p2'), item('d', 'p3')]
const names = (list: readonly PageRecord[]) => list.map(({ pageId, rotation }) => pageId + (rotation ? `@${rotation}` : '')).join(' ')

/** What a change makes of the pages and the items, which undoing it gives back whole. */
function after(change: PageChange) {
  const step = change(pages, items)
  if (!step) return undefined
  const [now, left] = [applyPatches(pages, step.pages), applyPatches(items, step.items)]
  expect(applyPatches(now, invertPatches(step.pages))).toEqual(pages)
  expect(applyPatches(left, invertPatches(step.items))).toEqual(items)
  return { pages: now, items: left.map(({ id }) => id).join('') }
}

describe('changing the pages', () => {
  it('turns a page to the right, and all the way round', () => {
    expect(names(after(turnPage('p2'))!.pages)).toBe('p1 p2@90 p3')
    expect(turnPage('p1')([own(0, 270)], [])!.pages[0].after).toEqual(own(0))
  })

  it('moves a page to where another is, either way, and not nowhere', () => {
    expect(names(after(movePage('p1', 2))!.pages)).toBe('p2 p3 p1')
    expect(names(after(movePage('p3', 0))!.pages)).toBe('p3 p1 p2')
    for (const to of [0, -1, 3]) expect(after(movePage('p1', to))).toBeUndefined()
  })

  it('deletes a page with all that is on it, and never the last one', () => {
    expect(after(deletePage('p2'))).toEqual({ pages: [pages[0], pages[2]], items: 'bd' })
    expect(deletePage('p1')([own(0)], [])).toBeUndefined()
  })

  it('adds an empty page after another, up to the most a document can have', () => {
    const [, blank] = after(addBlank('p1', { width: 300, height: 400 }))!.pages
    expect(blank).toMatchObject({ rotation: 0, width: 300, height: 400 })
    const full = Array.from({ length: MOST_PAGES }, (_, index) => own(index))
    expect(addBlank('p1', { width: 300, height: 400 })(full, [])).toBeUndefined()
  })

  it('does nothing to a page that is gone', () => {
    for (const change of [turnPage('x'), movePage('x', 0), deletePage('x'), addBlank('x', { width: 1, height: 1 })]) expect(after(change)).toBeUndefined()
  })
})

describe('what a document is put together from', () => {
  it('is its source as it came, while its pages are all of those, in order and not turned', () => {
    expect(partsOf(pages, [file(3)])).toBeUndefined()
    expect(partsOf(pages, [file(4)])).toHaveLength(3) // the last one was deleted
    expect(partsOf([own(1), own(0)], [file(2)])).toEqual([{ index: 1, turn: 0, from: 0 }, { index: 0, turn: 0, from: 0 }])
    const blank = { pageId: 'e', rotation: 180, width: 3, height: 4 } as const
    expect(partsOf([own(0, 90), blank], [file(2)])).toEqual([{ index: 0, turn: 90, from: 0 }, { width: 3, height: 4, turn: 180 }])
  })

  it('is the same only with the same pages, turned the same way', () => {
    expect(samePages(pages, [own(0), own(1), own(2)])).toBe(true)
    expect(samePages(pages, [own(0), own(1)])).toBe(false)
    expect(samePages(pages, [own(1), own(0), own(2)])).toBe(false)
    expect(samePages(pages, [own(0), own(1, 90), own(2)])).toBe(false)
  })
})

describe('pages of more than one PDF', () => {
  const other = (sourceIndex: number): PageRecord => ({ pageId: `q${sourceIndex + 1}`, sourceId: 't', sourceIndex, rotation: 0 })
  const files = [file(5, 'u'), file(2, 't'), file(3)]

  it('adds all of a file’s pages after another, as one step, up to the most a document can have', () => {
    const { pages: now } = after(addPages(file(2, 't'), 'p1'))!
    expect(now.map((page) => 'sourceId' in page && `${page.sourceId}${page.sourceIndex}`)).toEqual(['s0', 't0', 't1', 's1', 's2'])
    expect(new Set(now.map(({ pageId }) => pageId)).size).toBe(5)
    expect(after(addPages(file(1, 't')))!.pages.map((page) => 'sourceId' in page && page.sourceId)).toEqual(['s', 's', 's', 't'])
    expect(after(addPages(file(2, 't'), 'x'))).toBeUndefined()
    expect(addPages(file(MOST_PAGES - 3), 'p1')(pages, [])).toBeDefined()
    expect(addPages(file(MOST_PAGES - 2), 'p1')(pages, [])).toBeUndefined()
  })

  it('needs its base, also when none of its pages are left, and only the files that are used', () => {
    expect(sourcesOf([other(0), own(0)], files, 's')).toEqual([files[2], files[1]])
    expect(sourcesOf([other(0)], files, 's')).toEqual([files[2], files[1]])
    expect(sourcesOf(pages, files.slice(2))).toEqual([files[2]])
    expect(() => sourcesOf([other(0)], files.slice(2))).toThrow('gone')
  })

  it('says which file each page is from', () => {
    const [base, added] = [files[2], files[1]]
    expect(partsOf(pages, [base, added])).toBeUndefined()
    expect(partsOf([own(0), other(1)], [base, added])).toEqual([{ index: 0, turn: 0, from: 0 }, { index: 1, turn: 0, from: 1 }])
    expect(partsOf([other(0), other(1)], [file(2), added])).toHaveLength(2) // as many as the base has, but not its own
    expect(() => partsOf([other(0)], [base])).toThrow('gone')
  })
})
