import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { Maximize2, Minimize2, SlidersHorizontal, Trash2 } from 'lucide-react'
import { useStore, type StoreApi } from 'zustand'
import { Button } from '@/components/ui/button'
import type { Editor } from '@/lib/edit/editor'
import {
  around,
  dropAt,
  keepOn,
  lineUnder,
  resize,
  scaled,
  toColumn,
  toShown,
  upright,
  type Corner,
  type Rect,
  type ShownPage,
} from '@/lib/edit/geometry'
import { NAMES, type Item } from '@/lib/edit/items'
import { aspectOf, ID_LINE, idLineText, LINE_HEIGHT, roomBelow, textOf, today } from '@/lib/edit/text'
import type { PdfView } from '@/lib/render'
import type { Box, Point } from '@/lib/render/layout'
import type { PageRecord } from '@/lib/store'
import { cn } from '@/lib/utils'
import { useFocusBack } from '@/screens/useFocusBack'

const ARROWS: Record<string, [x: number, y: number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
}
const CORNERS: Corner[] = [[-1, -1], [1, -1], [-1, 1], [1, 1]]
const LATER = '••••-••••' // the ID, which finishing the document settles (D22)

interface PlacedItemsProps {
  view: PdfView
  editor: Editor
  /** The pages near enough to the view to be drawn, which the view keeps up to date. */
  shownPages: StoreApi<{ pages: ShownPage[] }>
  pages: PageRecord[]
  /** Who the ID lines name. */
  signer: string
  /** Something is about to be placed, so a press goes through to the page, even onto another item. */
  placing: boolean
  /** The chosen item's properties, where they aren't always there. */
  propertiesOpen: boolean
  onProperties: () => void
  scroller: RefObject<HTMLElement | null>
}

/** What has been placed on the pages that are drawn, over them. */
export function PlacedItems({ view, editor, shownPages, pages, signer, ...rest }: PlacedItemsProps) {
  const { mode, items, pictures, selected } = useStore(editor.state)
  const shown = useStore(shownPages, (state) => state.pages)
  const keys = useId()
  return createPortal(
    <>
      <p id={keys} hidden>
        Arrow keys move it, further with Shift. Delete removes it.
      </p>
      {shown.flatMap((page) =>
        items
          .filter(({ pageId }) => pageId === pages[page.index].pageId)
          .map((item) => {
            const text = textOf(item)
            const label = `${NAMES[item.type]}, page ${page.index + 1}${text === undefined ? '' : `: ${text}`}`
            const picture = 'pictureId' in item.props ? pictures.get(item.props.pictureId) : undefined
            if (mode !== 'edit') {
              const parts = layOut(item, toShown(item, page), page, signer)
              return (
                <div key={item.id} role="img" aria-label={label} className="absolute select-none" style={parts.frame}>
                  <Face {...{ item, parts, picture }} />
                </div>
              )
            }
            return (
              <PlacedItem
                key={item.id}
                {...{ item, page, shown, pages, label, picture, signer, editor, keys }}
                {...rest}
                selected={item.id === selected}
                column={view.overlay}
              />
            )
          }),
      )}
    </>,
    view.overlay,
  )
}

interface Parts {
  /** Round all of it, in the column. */
  frame: Box
  /** The item's own rectangle, in the frame. */
  own: Box
  /** The line under it, in the frame. */
  line?: { box: Box; says: string; size: number }
}

/** Where an item and the line under it go on screen, with its own rectangle at `rect` on the page as shown. */
function layOut(item: Item, rect: Rect, page: ShownPage, signer: string): Parts {
  const scale = page.box.width / page.width
  const says = roomBelow(item) ? idLineText(signer, today(), LATER) : undefined
  // A point to spare, as it is cut off where it ends and browsers measure text a little differently than they draw it.
  const width = says ? Math.max(rect.w, aspectOf(says) * LINE_HEIGHT * ID_LINE.size + 1) : 0
  const line = lineUnder(rect, width, ID_LINE.height, page)
  const frame = says ? around(rect, line) : rect
  const inFrame = ({ x, y, w, h }: Rect): Box => ({
    left: (x - frame.x) * scale,
    top: (y - frame.y) * scale,
    width: w * scale,
    height: h * scale,
  })
  return {
    frame: toColumn(frame, page),
    own: inFrame(rect),
    line: says ? { box: inFrame(line), says, size: ID_LINE.size * scale } : undefined,
  }
}

/** What an item shows. Ink is a picture's transparency, painted in the item's own colour. */
function Face({ item, parts: { own, line }, picture }: { item: Item; parts: Parts; picture?: string }) {
  const text = textOf(item)
  const { ink: color } = item.props
  return (
    <>
      {text === undefined ? (
        <span
          data-ink
          className="absolute bg-current text-black forced-color-adjust-none"
          style={{ ...own, color, maskImage: picture && `url("${picture}")`, maskSize: '100% 100%' }}
        />
      ) : (
        <span
          className="absolute whitespace-pre text-black forced-color-adjust-none"
          style={{ ...own, color, fontSize: own.height / LINE_HEIGHT, lineHeight: `${own.height}px` }}
        >
          {text}
        </span>
      )}
      {line && (
        <span
          data-id-line
          className="absolute overflow-clip border-t border-neutral-400 whitespace-pre text-neutral-600 forced-color-adjust-none"
          style={{ ...line.box, fontSize: line.size, lineHeight: `${line.box.height}px` }}
        >
          {line.says}
        </span>
      )}
    </>
  )
}

interface PlacedItemProps
  extends Pick<PlacedItemsProps, 'editor' | 'pages' | 'signer' | 'placing' | 'propertiesOpen' | 'onProperties' | 'scroller'> {
  item: Item
  page: ShownPage
  shown: ShownPage[]
  label: string
  picture?: string
  selected: boolean
  column: HTMLElement
  keys: string
}

/** A drag so far, in CSS pixels: of the whole item, or of one corner. */
interface Drag {
  by: Point
  corner?: Corner
  free: boolean
}

function PlacedItem(props: PlacedItemProps) {
  const { item, page, shown, pages, label, picture, signer, selected, placing, editor, column, scroller, keys } = props
  const { propertiesOpen, onProperties } = props
  const wrapper = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const grab = useRef<{ from: Point; moved: boolean; corner?: Corner }>(undefined)
  const [drag, setDrag] = useState<Drag>()
  useFocusBack(wrapper, scroller) // it may be deleted, or its page scrolled far away
  const rect = toShown(item, page)
  const below = roomBelow(item)
  const isText = textOf(item) !== undefined

  const resized = ({ by, corner, free }: Drag) => {
    if (!corner) return rect
    const scale = page.box.width / page.width
    return resize(page, rect, corner, { x: by.left / scale, y: by.top / scale }, { free: free && !isText, below })
  }
  const parts = layOut(item, drag ? resized(drag) : rect, page, signer)
  const { frame, own } = parts
  const moving = drag && !drag.corner
  // Round what a corner resizes, so only down to the line under it. Text is short, so its handles stand clear of it.
  const beside = isText ? 8 : 4
  const ring = { left: own.left - beside, top: own.top - 4, width: own.width + beside * 2, height: own.height + (parts.line ? 4 : 8) }

  // In the column, not the window, so scrolling while dragging doesn't throw it off.
  const pointAt = (event: PointerEvent): Point => {
    const { top, left } = column.getBoundingClientRect()
    return { top: event.clientY - top, left: event.clientX - left }
  }
  const dragged = (event: PointerEvent): Drag | undefined => {
    if (!grab.current) return undefined
    const { from, corner } = grab.current
    const { top, left } = pointAt(event)
    const by = { top: top - from.top, left: left - from.left }
    grab.current.moved ||= Math.hypot(by.top, by.left) > 3 // less is a hand that shakes in a click
    return grab.current.moved ? { by, corner, free: event.shiftKey } : undefined
  }
  const letGo = () => {
    grab.current = undefined
    setDrag(undefined)
  }
  const setPlace = (to: Rect, held = false) => editor.change(item.id, upright(to, page), held)
  /** Undefined at the limit, where it would stay the same size. */
  const sizeBy = (by: number) => {
    const to = scaled(page, rect, by, below)
    return Math.abs(to.w - rect.w) < 0.01 ? undefined : () => setPlace(to)
  }

  const take = (event: PointerEvent<HTMLElement>, corner?: Corner) => {
    // With a finger an item is chosen first, so a swipe that starts on one still scrolls.
    if (event.button !== 0 || !event.isPrimary || (event.pointerType === 'touch' && !selected)) return
    editor.select(item.id)
    event.currentTarget.setPointerCapture(event.pointerId)
    grab.current = { from: pointAt(event), moved: false, corner }
  }
  const drop = (event: PointerEvent<HTMLElement>) => {
    const end = dragged(event)
    letGo()
    if (!end) return
    if (end.corner) return setPlace(resized(end))
    const start = toColumn(rect, page)
    const middle = { top: start.top + start.height / 2 + end.by.top, left: start.left + start.width / 2 + end.by.left }
    const to = dropAt(shown, middle, { width: rect.w, height: rect.h }, below)
    flushSync(() => editor.change(item.id, { ...upright(to.rect, to.page), pageId: pages[to.page.index].pageId }))
    button.current?.focus({ preventScroll: true }) // a new page moves it among the items, which drops the focus
  }
  const dragging = {
    onPointerMove: (event: PointerEvent) => setDrag(dragged(event)),
    onPointerUp: drop,
    onPointerCancel: letGo,
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const arrow = ARROWS[event.key]
    if (arrow) {
      event.preventDefault()
      wrapper.current!.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      const step = event.shiftKey ? 10 : 1
      const to = keepOn(page, { ...rect, x: rect.x + arrow[0] * step, y: rect.y + arrow[1] * step }, below)
      if (to.x !== rect.x || to.y !== rect.y) setPlace(to, event.repeat)
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      editor.remove(item.id)
    } else if (event.key === 'Escape') {
      if (grab.current) return letGo()
      editor.select()
      scroller.current?.focus({ preventScroll: true })
    }
  }

  return (
    <div
      ref={wrapper}
      className={cn('absolute', selected && 'z-10')}
      style={{ ...frame, translate: moving ? `${drag.by.left}px ${drag.by.top}px` : undefined }}
      onKeyDown={onKeyDown}
    >
      <button
        ref={button}
        type="button"
        aria-label={label}
        aria-describedby={keys}
        data-selected={selected || undefined}
        data-dragging={moving || undefined}
        onFocus={() => editor.select(item.id)}
        onClick={(event) => {
          editor.select(item.id)
          event.currentTarget.focus({ preventScroll: true }) // Safari doesn't
        }}
        onPointerDown={(event) => take(event)}
        {...dragging}
        className={cn(
          'group absolute -inset-1 cursor-grab rounded-sm outline-none select-none data-selected:touch-none',
          'transition-[scale,box-shadow] duration-150 ease-out',
          'data-dragging:scale-[1.03] data-dragging:cursor-grabbing data-dragging:shadow-[0_12px_32px_-12px_rgb(0_0_0/0.35)]',
          'scroll-m-20', // room for what is beside it
          // However small it is shown, there is room for a finger.
          'before:absolute before:top-1/2 before:left-1/2 before:size-full before:-translate-1/2 pointer-coarse:before:min-h-11 pointer-coarse:before:min-w-11',
          !placing && 'pointer-events-auto',
        )}
      >
        <span className="absolute inset-1">
          <span
            className={cn(
              'absolute rounded-sm transition-[box-shadow,background-color] duration-150 ease-out',
              selected
                ? 'bg-paper-accent/8 ring-2 ring-paper-accent group-focus-visible:ring-3'
                : 'group-hover:ring-1 group-hover:ring-paper-accent/50 group-focus-visible:ring-3 group-focus-visible:ring-paper-accent/60',
            )}
            style={ring}
          />
          <Face {...{ item, parts, picture }} />
        </span>
      </button>
      {selected && !moving && !placing && (
        <>
          {CORNERS.map((corner) => (
            <Handle
              key={corner.join()}
              {...{ corner, ring }}
              onPointerDown={(event) => {
                take(event, corner)
                button.current!.focus({ preventScroll: true }) // so Escape lets go of it
              }}
              {...dragging}
            />
          ))}
          {!drag && (
            <ItemTools
              type={item.type}
              scroller={scroller}
              smaller={sizeBy(1 / 1.1)}
              larger={sizeBy(1.1)}
              {...{ propertiesOpen, onProperties }}
              onDelete={() => editor.remove(item.id)}
            />
          )}
        </>
      )}
    </div>
  )
}

interface HandleProps {
  corner: Corner
  ring: Box
  onPointerDown: (event: PointerEvent<HTMLElement>) => void
  onPointerMove: (event: PointerEvent<HTMLElement>) => void
  onPointerUp: (event: PointerEvent<HTMLElement>) => void
  onPointerCancel: () => void
}

/** A corner to drag. Smaller and Larger do the same for the keyboard. */
function Handle({ corner: [right, down], ring, ...dragging }: HandleProps) {
  return (
    <span
      aria-hidden
      data-corner={`${down > 0 ? 'bottom' : 'top'}-${right > 0 ? 'right' : 'left'}`}
      onMouseDown={(event) => event.preventDefault()} // or it would take the focus from the item
      {...dragging}
      style={{ left: ring.left + (right > 0 ? ring.width : 0), top: ring.top + (down > 0 ? ring.height : 0) }}
      className={cn(
        'pointer-events-auto absolute size-2.5 -translate-1/2 touch-none rounded-full bg-white ring-2 ring-paper-accent',
        // There is more of it to take hold of, outwards, so it doesn't cover what it belongs to.
        'before:absolute before:size-5 pointer-coarse:before:size-11',
        right > 0 ? 'before:left-0' : 'before:right-0',
        down > 0 ? 'before:top-0' : 'before:bottom-0',
        right === down ? 'cursor-nwse-resize' : 'cursor-nesw-resize',
      )}
    />
  )
}

interface ItemToolsProps extends Pick<PlacedItemsProps, 'propertiesOpen' | 'onProperties' | 'scroller'> {
  type: Item['type']
  smaller?: () => void
  larger?: () => void
  onDelete: () => void
}

/** Below the chosen item, or above it where the view ends too soon. */
function ItemTools({ type, smaller, larger, propertiesOpen, onProperties, scroller, onDelete }: ItemToolsProps) {
  const bar = useRef<HTMLDivElement>(null)
  // After every render, as each may have moved the item.
  useLayoutEffect(() => {
    const { offsetWidth: width, offsetHeight: height, parentElement, style } = bar.current!
    const item = parentElement!.getBoundingClientRect()
    const { top, left } = scroller.current!.getBoundingClientRect()
    const [right, bottom] = [left + scroller.current!.clientWidth, top + scroller.current!.clientHeight]
    const [under, over] = [item.bottom + 12, item.top - 12 - height]
    // On it, when it is taller than the view.
    const y = under + height <= bottom ? under : over >= top ? over : bottom - height - 8
    const x = Math.max(Math.min(item.left + (item.width - width) / 2, right - width - 8), left + 8)
    style.top = `${y - item.top}px`
    style.left = `${x - item.left}px`
  })
  return (
    <div
      ref={bar}
      role="group"
      aria-label={NAMES[type]}
      className="pointer-events-auto absolute flex rounded-lg bg-popover p-1 text-popover-foreground shadow-[0_8px_24px_-8px_rgb(0_0_0/0.25)] ring-1 ring-foreground/10"
    >
      <Button variant="ghost" size="icon" aria-label="Smaller" title="Smaller" aria-disabled={!smaller} onClick={smaller}>
        <Minimize2 className="size-5" strokeWidth={1.5} />
      </Button>
      <Button variant="ghost" size="icon" aria-label="Larger" title="Larger" aria-disabled={!larger} onClick={larger}>
        <Maximize2 className="size-5" strokeWidth={1.5} />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Properties"
        title="Properties"
        aria-expanded={propertiesOpen}
        onClick={onProperties}
        className="lg:hidden"
      >
        <SlidersHorizontal className="size-5" strokeWidth={1.5} />
      </Button>
      <Button variant="ghost" size="icon" aria-label={`Delete ${type}`} title="Delete" onClick={onDelete}>
        <Trash2 className="size-5" strokeWidth={1.5} />
      </Button>
    </div>
  )
}
