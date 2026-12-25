import type { Part } from '../export/assemble'
import type { PageRecord } from '../store'
import type { Size } from '../render/layout'
import type { Rotation } from './geometry'
import type { Item, PageStep } from './items'

/** The most pages a document can have (§9). */
export const MOST_PAGES = 1000

/** Whether these are the same pages in the same order, turned the same way. What a page holds never changes. */
export const samePages = (a: readonly PageRecord[], b: readonly PageRecord[]) =>
  a.length === b.length && a.every(({ pageId, rotation }, at) => pageId === b[at].pageId && rotation === b[at].rotation)

/** What to put these pages together from, or undefined where they are all `count` pages of the source, as they came. */
export function partsOf(pages: readonly PageRecord[], count: number): Part[] | undefined {
  const isOwn = (page: PageRecord, at: number) => 'sourceIndex' in page && page.sourceIndex === at && !page.rotation
  if (pages.length === count && pages.every(isOwn)) return undefined
  return pages.map((page) =>
    'sourceIndex' in page ? { index: page.sourceIndex, turn: page.rotation } : { width: page.width, height: page.height, turn: page.rotation },
  )
}

/** What the page tools do, each as one step. Undefined where there is nothing to do. */
export type PageChange = (pages: readonly PageRecord[], items: readonly Item[]) => PageStep | undefined

/** Turns a page a quarter to the right. */
export const turnPage = (pageId: string): PageChange => (pages) => {
  const at = pages.findIndex((page) => page.pageId === pageId)
  const before = pages[at]
  return before && { pages: [{ at, before, after: { ...before, rotation: ((before.rotation + 90) % 360) as Rotation } }], items: [] }
}

/** Moves a page to where the one at `to` (0-based) is. */
export const movePage = (pageId: string, to: number): PageChange => (pages) => {
  const at = pages.findIndex((page) => page.pageId === pageId)
  if (at < 0 || to === at || !pages[to]) return undefined
  return { pages: [{ at, before: pages[at] }, { at: to, after: pages[at] }], items: [] }
}

/** Takes a page out, and what was placed on it. A document keeps its last page. */
export const deletePage = (pageId: string): PageChange => (pages, items) => {
  const at = pages.findIndex((page) => page.pageId === pageId)
  if (at < 0 || pages.length === 1) return undefined
  const placed = items.flatMap((before, at) => (before.pageId === pageId ? [{ at, before }] : []))
  return { pages: [{ at, before: pages[at] }], items: placed.toReversed() } // the last one first, so every place still holds
}

/** Puts an empty page of this size, in points, after another. */
export const addBlank = (after: string, { width, height }: Size): PageChange => (pages) => {
  const at = pages.findIndex((page) => page.pageId === after)
  if (at < 0 || pages.length >= MOST_PAGES) return undefined
  return { pages: [{ at: at + 1, after: { pageId: crypto.randomUUID(), rotation: 0, width, height } }], items: [] }
}
