import { useEffect, useRef, useState } from 'react'
import {
  DndContext,
  DragOverlay,
  MouseSensor,
  pointerWithin,
  TouchSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import { useStore } from 'zustand'
import type { Editor } from '@/lib/edit/editor'
import { movePage } from '@/lib/edit/pages'
import type { PdfView } from '@/lib/render'
import type { PageRecord } from '@/lib/store'
import { cn } from '@/lib/utils'
import { toolsOf } from '@/screens/toolsOf'

const PICTURE = { width: 64, height: 88 } // the w-16 and h-22 below

// What a drag is said as: nothing, as the page tools are the way to move a page by the keyboard.
const QUIET = {
  screenReaderInstructions: { draggable: '' },
  announcements: { onDragStart: () => undefined, onDragOver: () => undefined, onDragEnd: () => undefined, onDragCancel: () => undefined },
}

interface ThumbnailsProps {
  view: PdfView
  editor: Editor
  pages: readonly PageRecord[]
  current: number
}

/**
 * The strip of page pictures, which can be dragged into another order. Each is drawn when it first scrolls near, one at a
 * time so the open page comes first, and again only when it is turned.
 */
// shortcut: a drawn picture is kept, at most about 90 MB for 1,000 pages at 2x; free the far ones if phones run short.
export function Thumbnails({ view, editor, pages, current }: ThumbnailsProps) {
  const list = useRef<HTMLOListElement>(null)
  const [drawn] = useState(() => new WeakSet<HTMLCanvasElement>())
  const [dragged, setDragged] = useState<string>()
  const [hovered, setHovered] = useState<string>()
  const canEdit = useStore(editor.state, (state) => state.mode === 'edit')
  // A finger that moves at once scrolls the strip.
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
  )

  useEffect(() => {
    const waiting = new Set<HTMLCanvasElement>()
    let drawing = false
    const draw = async () => {
      if (drawing) return
      drawing = true
      // Pages that scroll near meanwhile join the set, and so this loop.
      for (const canvas of waiting) {
        waiting.delete(canvas)
        near.unobserve(canvas)
        await view.thumbnail(Number(canvas.dataset.thumbnail), canvas, PICTURE).then(
          () => drawn.add(canvas),
          () => {}, // it stays blank
        )
      }
      drawing = false
    }
    const near = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          if (isIntersecting) waiting.add(target as HTMLCanvasElement)
          else waiting.delete(target as HTMLCanvasElement)
        }
        void draw()
      },
      { root: list.current, rootMargin: '0px 200px' },
    )
    for (const canvas of list.current!.querySelectorAll('canvas')) if (!drawn.has(canvas)) near.observe(canvas)
    return () => {
      waiting.clear()
      near.disconnect()
    }
  }, [view, drawn])

  useEffect(() => {
    list.current!.children[current - 1]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [current])

  const indexOf = (id: unknown) => pages.findIndex(({ pageId }) => pageId === id)
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    setDragged(undefined)
    if (over && over.id !== active.id) void editor.arrange(movePage(String(active.id), indexOf(over.id)))
  }

  return (
    <nav aria-label="Pages">
      <DndContext
        sensors={sensors}
        collisionDetection={pointerWithin}
        accessibility={QUIET}
        onDragStart={({ active }) => {
          setHovered(undefined)
          setDragged(String(active.id))
        }}
        onDragEnd={onDragEnd}
        onDragCancel={() => setDragged(undefined)}
      >
        <ol ref={list} className="flex overflow-x-auto overscroll-x-contain px-2 py-2" onPointerLeave={() => setHovered(undefined)}>
          {pages.map(({ pageId, rotation }, index) => (
            <Thumbnail
              // Turned, it is another picture.
              key={`${pageId} ${rotation}`}
              pageId={pageId}
              page={index + 1}
              isCurrent={index + 1 === current}
              canDrag={canEdit && pages.length > 1}
              from={dragged === undefined ? undefined : indexOf(dragged) + 1}
              onOpen={() => view.scrollToPage(index + 1)}
              onHover={() => dragged === undefined && setHovered(pageId)}
              tools={canEdit && hovered === pageId ? toolsOf({ view, editor, pages, current: index + 1 }) : undefined}
            />
          ))}
        </ol>
        <DragOverlay dropAnimation={null}>
          {dragged !== undefined && (
            <span className="grid h-22 w-16 cursor-grabbing place-items-center rounded-xs bg-popover text-sm font-medium shadow-[0_16px_40px_-12px_rgb(0_0_0/0.4)] ring-2 ring-primary tabular-nums">
              {indexOf(dragged) + 1}
            </span>
          )}
        </DragOverlay>
      </DndContext>
    </nav>
  )
}

interface ThumbnailProps {
  pageId: string
  page: number
  isCurrent: boolean
  canDrag: boolean
  /** The page being dragged, if one is. */
  from?: number
  onOpen: () => void
  onHover: () => void
  /** While a mouse is over it. */
  tools?: ReturnType<typeof toolsOf>
}

function Thumbnail({ pageId, page, isCurrent, canDrag, from, onOpen, onHover, tools }: ThumbnailProps) {
  const drag = useDraggable({ id: pageId, disabled: !canDrag })
  const { setNodeRef, isOver } = useDroppable({ id: pageId })
  return (
    <li
      ref={setNodeRef}
      className="relative scroll-mx-24"
      onPointerEnter={(event) => event.pointerType === 'mouse' && onHover()}
    >
      <button
        ref={drag.setNodeRef}
        type="button"
        aria-label={`Page ${page}`}
        aria-current={isCurrent ? 'page' : undefined}
        {...drag.listeners}
        onClick={onOpen}
        className={cn(
          'group grid touch-manipulation justify-items-center gap-1 rounded-md p-1.5 text-xs text-muted-foreground tabular-nums outline-none select-none [-webkit-touch-callout:none] focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=page]:font-medium aria-[current=page]:text-primary',
          page === from && 'opacity-40',
        )}
      >
        <span className="grid h-22 w-16 place-items-center">
          <canvas
            data-thumbnail={page}
            width={3}
            height={4}
            className={cn(
              'max-h-full w-16 rounded-xs bg-white object-contain ring-1 ring-foreground/10 transition-shadow duration-150 ease-out group-hover:ring-foreground/30',
              isCurrent && 'ring-2 ring-primary group-hover:ring-primary',
            )}
          />
        </span>
        {page}
      </button>
      {/* Where it would go: before this one, or after it when it comes from the left. */}
      {isOver && from !== undefined && from !== page && (
        <span aria-hidden className={cn('absolute top-1.5 h-22 w-0.5 rounded-full bg-primary', from > page ? '-left-px' : '-right-px')} />
      )}
      {tools && (
        // A mouse's short way to what is in the page tools, so not for the keyboard or a screen reader as well.
        <span aria-hidden className="absolute inset-x-0.5 bottom-7 flex animate-in justify-center rounded-md bg-popover shadow-sm ring-1 ring-foreground/10 duration-150 ease-out fade-in-0">
          {[tools.turn, tools.blank, tools.remove].map(({ icon: Icon, label, run }) => (
            <button
              key={label}
              type="button"
              tabIndex={-1}
              title={label}
              disabled={!run}
              onClick={() => void run?.()}
              className="grid size-6 place-items-center rounded-md text-foreground hover:bg-accent disabled:opacity-40"
            >
              <Icon className="size-3.5" strokeWidth={1.5} />
            </button>
          ))}
        </span>
      )}
    </li>
  )
}
