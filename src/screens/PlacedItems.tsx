import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { Trash2 } from 'lucide-react'
import { useStore, type StoreApi } from 'zustand'
import { Button } from '@/components/ui/button'
import type { Editor } from '@/lib/edit/editor'
import { dropAt, keepOn, toColumn, toShown, upright, type ShownPage } from '@/lib/edit/geometry'
import type { Item } from '@/lib/edit/items'
import type { PdfView } from '@/lib/render'
import type { Point } from '@/lib/render/layout'
import type { PageRecord } from '@/lib/store'
import { cn } from '@/lib/utils'

const ARROWS: Record<string, [x: number, y: number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
}

interface PlacedItemsProps {
  view: PdfView
  editor: Editor
  /** The pages near enough to the view to be drawn, which the view keeps up to date. */
  shownPages: StoreApi<{ pages: ShownPage[] }>
  pages: PageRecord[]
  /** Something is about to be placed, so a press goes through to the page, even onto another item. */
  placing: boolean
  scroller: RefObject<HTMLElement | null>
}

/** What has been placed on the pages that are drawn, over them. */
export function PlacedItems({ view, editor, shownPages, pages, placing, scroller }: PlacedItemsProps) {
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
            const label = `${item.type === 'initials' ? 'Initials' : 'Signature'}, page ${page.index + 1}`
            const picture = pictures.get(item.props.pictureId)
            if (mode !== 'edit') {
              const box = toColumn(toShown(item, page), page)
              return <img key={item.id} src={picture} alt={label} className="absolute" style={box} />
            }
            return (
              <PlacedItem
                key={item.id}
                {...{ item, page, shown, pages, label, picture, placing, editor, scroller, keys }}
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

interface PlacedItemProps extends Pick<PlacedItemsProps, 'editor' | 'pages' | 'placing' | 'scroller'> {
  item: Item
  page: ShownPage
  shown: ShownPage[]
  label: string
  picture?: string
  selected: boolean
  column: HTMLElement
  keys: string
}

function PlacedItem(props: PlacedItemProps) {
  const { item, page, shown, pages, label, picture, selected, placing, editor, column, scroller, keys } = props
  const wrapper = useRef<HTMLDivElement>(null)
  const grab = useRef<{ from: Point; moved: boolean }>(undefined)
  const [by, setBy] = useState<Point>()
  const rect = toShown(item, page)
  const box = toColumn(rect, page)

  // Deleted, or its page was scrolled far away: the keys go back to the document.
  useLayoutEffect(() => {
    const element = wrapper.current!
    const pages = scroller.current
    return () => {
      if (element.contains(document.activeElement)) pages?.focus({ preventScroll: true })
    }
  }, [scroller])

  // In the column, not the window, so scrolling while dragging doesn't throw it off.
  const pointAt = (event: PointerEvent): Point => {
    const { top, left } = column.getBoundingClientRect()
    return { top: event.clientY - top, left: event.clientX - left }
  }
  const dragged = (event: PointerEvent) => {
    if (!grab.current) return undefined
    const { top, left } = pointAt(event)
    const by = { top: top - grab.current.from.top, left: left - grab.current.from.left }
    grab.current.moved ||= Math.hypot(by.top, by.left) > 3 // less is a hand that shakes in a click
    return grab.current.moved ? by : undefined
  }
  const letGo = () => {
    grab.current = undefined
    setBy(undefined)
  }

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    // With a finger an item is chosen first, so a swipe that starts on one still scrolls.
    if (event.button !== 0 || !event.isPrimary || (event.pointerType === 'touch' && !selected)) return
    editor.select(item.id)
    event.currentTarget.setPointerCapture(event.pointerId)
    grab.current = { from: pointAt(event), moved: false }
  }
  const onPointerUp = (event: PointerEvent<HTMLElement>) => {
    const by = dragged(event)
    letGo()
    if (!by) return
    const middle = { top: box.top + box.height / 2 + by.top, left: box.left + box.width / 2 + by.left }
    const to = dropAt(shown, middle, { width: rect.w, height: rect.h })
    const button = event.currentTarget
    flushSync(() => editor.move(item.id, { ...upright(to.rect, to.page), pageId: pages[to.page.index].pageId }))
    button.focus({ preventScroll: true }) // a new page moves it among the items, which drops the focus
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const arrow = ARROWS[event.key]
    if (arrow) {
      event.preventDefault()
      wrapper.current!.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      const step = event.shiftKey ? 10 : 1
      const to = keepOn(page, { ...rect, x: rect.x + arrow[0] * step, y: rect.y + arrow[1] * step })
      if (to.x !== rect.x || to.y !== rect.y) {
        editor.move(item.id, { ...upright(to, page), pageId: item.pageId }, event.repeat)
      }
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
      style={{ ...box, translate: by && `${by.left}px ${by.top}px` }}
      onKeyDown={onKeyDown}
    >
      <button
        type="button"
        aria-label={label}
        aria-describedby={keys}
        data-selected={selected || undefined}
        data-dragging={by ? true : undefined}
        onFocus={() => editor.select(item.id)}
        onClick={(event) => {
          editor.select(item.id)
          event.currentTarget.focus({ preventScroll: true }) // Safari doesn't
        }}
        onPointerDown={onPointerDown}
        onPointerMove={(event) => setBy(dragged(event))}
        onPointerUp={onPointerUp}
        onPointerCancel={letGo}
        className={cn(
          'absolute -inset-1 cursor-grab rounded-sm p-1 outline-none select-none',
          'transition-[scale,box-shadow,background-color] duration-150 ease-out',
          'not-data-selected:hover:ring-1 not-data-selected:hover:ring-paper-accent/50 focus-visible:ring-3 focus-visible:ring-paper-accent/60',
          'data-selected:touch-none data-selected:bg-paper-accent/8 data-selected:ring-2 data-selected:ring-paper-accent',
          'data-dragging:scale-[1.03] data-dragging:cursor-grabbing data-dragging:shadow-[0_12px_32px_-12px_rgb(0_0_0/0.35)]',
          // However small it is shown, there is room for a finger.
          'before:absolute before:top-1/2 before:left-1/2 before:size-full before:-translate-1/2 pointer-coarse:before:min-h-11 pointer-coarse:before:min-w-11',
          !placing && 'pointer-events-auto',
        )}
      >
        <img src={picture} alt="" draggable={false} className="size-full" />
      </button>
      {selected && !by && !placing && (
        <ItemTools kind={item.type} scroller={scroller} onDelete={() => editor.remove(item.id)} />
      )}
    </div>
  )
}

/** Below the chosen item, or above it where the view ends too soon. */
function ItemTools({ kind, scroller, onDelete }: Pick<PlacedItemsProps, 'scroller'> & { kind: Item['type']; onDelete: () => void }) {
  const bar = useRef<HTMLDivElement>(null)
  const [above, setAbove] = useState(false)
  useLayoutEffect(() => {
    const end = scroller.current?.getBoundingClientRect().bottom ?? Infinity
    setAbove(bar.current!.getBoundingClientRect().bottom > end)
  }, [scroller])
  return (
    <div
      ref={bar}
      className={cn(
        'pointer-events-auto absolute left-1/2 -translate-x-1/2 rounded-lg bg-popover p-1 text-popover-foreground shadow-[0_8px_24px_-8px_rgb(0_0_0/0.25)] ring-1 ring-foreground/10',
        above ? 'bottom-full mb-3' : 'top-full mt-3',
      )}
    >
      <Button variant="ghost" size="icon" aria-label={`Delete ${kind}`} title="Delete" onClick={onDelete}>
        <Trash2 className="size-5" strokeWidth={1.5} />
      </Button>
    </div>
  )
}
