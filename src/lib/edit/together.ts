import type { Point } from '../render/layout'
import { around, dropAt, keepOn, LEAST, overlap, toColumn, toShown, upright, type Paper, type Rect, type ShownPage } from './geometry'
import type { Item, Place } from './items'
import { roomBelow } from './text'

// Changes to where several items are at once (D54). What is on one page is moved as one, so it keeps its arrangement and
// stops at the page's edge together.

/** A page as it is laid out, and the id items know it by. */
export interface Sheet extends ShownPage {
  pageId: string
}

/** An item, and its rectangle on its page as shown. */
export interface OnSheet {
  item: Item
  page: Sheet
  rect: Rect
}

/** New places, by item id. */
export type Places = Record<string, Place>

export const sheetsOf = (pages: readonly ShownPage[], records: readonly { pageId: string }[]): Sheet[] =>
  pages.map((page) => ({ ...page, pageId: records[page.index].pageId }))

/** Where items are shown, without those on a page that isn't laid out. */
export const onSheets = (items: readonly Item[], sheets: readonly Sheet[]): OnSheet[] =>
  items.flatMap((item) => {
    const page = sheets.find(({ pageId }) => pageId === item.pageId)
    return page ? [{ item, page, rect: toShown(item, page) }] : []
  })

interface Group {
  page: Sheet
  /** The smallest rectangle round all of it. */
  round: Rect
  /** The room it needs under that. */
  below: number
}

/** Moves what is on each page to where `to` takes the rectangle round it. On a page it is too big for, it shrinks with that. */
function movePages(chosen: readonly OnSheet[], to: (group: Group) => { page: Sheet; rect: Rect }): Places {
  const places: Places = {}
  for (const page of new Set(chosen.map(({ page }) => page))) {
    const those = chosen.filter((one) => one.page === page)
    const round = those.map(({ rect }) => rect).reduce((all, rect) => around(all, rect))
    const bottom = round.y + round.h
    const below = Math.max(...those.map(({ item, rect }) => roomBelow(item) - (bottom - rect.y - rect.h)))
    const end = to({ page, round, below })
    const scale = end.rect.w / round.w
    for (const { item, rect } of those) {
      const { x, y, w, h } = rect
      const there = { x: end.rect.x + (x - round.x) * scale, y: end.rect.y + (y - round.y) * scale, w: w * scale, h: h * scale }
      places[item.id] = { ...upright(there, end.page), pageId: end.page.pageId }
    }
  }
  return places
}

/** Let go `by` CSS pixels from where they are: on the page under the middle of what was on one page, or the nearest. */
export const dropBy = (chosen: readonly OnSheet[], by: Point, sheets: readonly Sheet[]) =>
  movePages(chosen, ({ page, round, below }) => {
    const { top, left, width, height } = toColumn(round, page)
    const middle = { top: top + height / 2 + by.top, left: left + width / 2 + by.left }
    return dropAt(sheets, middle, { width: round.w, height: round.h }, below)
  })

/** Moved by so many points, as far as the page goes. Undefined where none of it can move. */
export function nudge(chosen: readonly OnSheet[], x: number, y: number): Places | undefined {
  let moved = false
  const places = movePages(chosen, ({ page, round, below }) => {
    const rect = keepOn(page, { ...round, x: round.x + x, y: round.y + y }, below)
    moved ||= Math.abs(rect.x - round.x) + Math.abs(rect.y - round.y) > 0.001
    return { page, rect }
  })
  return moved ? places : undefined
}

const BESIDE = 10 // points

/** Where a copy goes: a little right and down, or the other way where the page ends, as it would hide what is under it. */
export function beside(page: ShownPage, rect: Rect, below: number): Rect {
  const x = rect.x + (rect.x + rect.w + BESIDE <= page.width ? BESIDE : -BESIDE)
  const y = rect.y + (rect.y + rect.h + below + BESIDE <= page.height ? BESIDE : -BESIDE)
  return keepOn(page, { ...rect, x, y }, below)
}

export const copyBeside = (chosen: readonly OnSheet[]) =>
  movePages(chosen, ({ page, round, below }) => ({ page, rect: beside(page, round, below) }))

/**
 * Where copies of an item go on every other page (D55): as far from the page's nearest corner, as shown, as it is from
 * its own, and on the page. A page that already has the same ink there gets none.
 */
export function onEveryPage(one: Item, pages: readonly (Paper & { pageId: string })[], items: readonly Item[]): (Place & { pageId: string })[] {
  const own = pages.find(({ pageId }) => pageId === one.pageId)
  if (!own || !('pictureId' in one.props)) return []
  const { pictureId } = one.props
  const rect = toShown(one, own)
  const right = rect.x + rect.w / 2 > own.width / 2
  const bottom = rect.y + rect.h / 2 > own.height / 2
  return pages.flatMap((page) => {
    if (page === own) return []
    const x = right ? page.width - (own.width - rect.x) : rect.x
    const y = bottom ? page.height - (own.height - rect.y) : rect.y
    const to = keepOn(page, { ...rect, x, y }, roomBelow(one))
    if (Math.min(to.w, to.h) < Math.min(LEAST, rect.w, rect.h)) return [] // a page too small to hold them
    const same = (item: Item) => item.pageId === page.pageId && item.type === one.type && 'pictureId' in item.props && item.props.pictureId === pictureId
    return items.some((item) => same(item) && overlap(toShown(item, page), to)) ? [] : [{ ...upright(to, page), pageId: page.pageId }]
  })
}

export type Side = 'left' | 'centre' | 'right' | 'top'

/** Lined up with each other by where each is on its own page, so it also works across pages. */
export function align(chosen: readonly OnSheet[], side: Side): Places {
  const all = chosen.map(({ rect }) => rect).reduce((all, rect) => around(all, rect))
  return Object.fromEntries(
    chosen.map(({ item, page, rect }) => {
      const to = {
        left: { x: all.x },
        centre: { x: all.x + (all.w - rect.w) / 2 },
        right: { x: all.x + all.w - rect.w },
        top: { y: all.y },
      }[side]
      return [item.id, { ...upright(keepOn(page, { ...rect, ...to }, roomBelow(item)), page), pageId: page.pageId }]
    }),
  )
}
