import { useRef, useState, type PointerEvent, type RefObject } from 'react'
import { createPortal, flushSync } from 'react-dom'
import type { StoreApi } from 'zustand'
import { INKS } from '@/lib/ink'
import { drawOn } from '@/lib/edit/drawing'
import type { Editor } from '@/lib/edit/editor'
import { pageAt, pointOn, toColumn, type ShownPage } from '@/lib/edit/geometry'
import { lineArt, PEN, type Item } from '@/lib/edit/items'
import type { PageRecord } from '@/lib/store'

interface DrawOnPageProps {
  editor: Editor
  column: HTMLElement
  shownPages: StoreApi<{ pages: ShownPage[] }>
  pages: PageRecord[]
  /** The item last drawn on each page, by the page's id, which the next line there is added to. */
  lastRef: RefObject<ReadonlyMap<string, string>>
}

interface Line {
  /** What draws it: a palm that rests on the screen meanwhile is another pointer. */
  pointer: { id: number; type: string }
  page: ShownPage
  /** On the page as shown: x, y, x, y… */
  points: number[]
}

const LEAST_STEP = 0.75 // points: closer ones show nothing but how a hand shakes

/** Else a finger that lifts while it moves is a fling to the browser, and the next tap, on Done say, only ends that. */
const takeTouches = (sheet: HTMLElement | null) => sheet?.addEventListener('touchstart', (event) => event.preventDefault(), { passive: false })

/** A sheet over the pages that is drawn on. Each line is on the page as soon as it ends, as one step to undo. */
// shortcut: a finger draws, so it can't scroll meanwhile; let two fingers scroll if people ask.
export function DrawOnPage({ editor, column, shownPages, pages, lastRef }: DrawOnPageProps) {
  const now = useRef<Line>(undefined)
  const [line, setLine] = useState<Line>()

  const add = ({ page, points }: Line, event: { clientX: number; clientY: number }) => {
    const { top, left } = column.getBoundingClientRect()
    const { x, y } = pointOn(page, { top: event.clientY - top, left: event.clientX - left }, PEN / 2)
    if (points.length && Math.hypot(x - points.at(-2)!, y - points.at(-1)!) < LEAST_STEP) return
    points.push(x, y)
  }
  const start = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !event.isPrimary) return
    // One line at a time, but a pen is meant even where a palm was down first.
    if (now.current && !(event.pointerType === 'pen' && now.current.pointer.type === 'touch')) return
    const { top, left } = column.getBoundingClientRect()
    const page = pageAt(shownPages.getState().pages, { top: event.clientY - top, left: event.clientX - left })
    if (!page) return
    event.currentTarget.setPointerCapture(event.pointerId)
    now.current = { pointer: { id: event.pointerId, type: event.pointerType }, page, points: [] }
    add(now.current, event)
    setLine({ ...now.current })
  }
  const move = (event: PointerEvent) => {
    const line = now.current
    if (line?.pointer.id !== event.pointerId) return
    const all = event.nativeEvent.getCoalescedEvents?.() ?? []
    for (const one of all.length ? all : [event]) add(line, one)
    setLine({ ...line })
  }
  const stop = () => {
    now.current = undefined
    setLine(undefined)
  }
  const end = (event: PointerEvent) => {
    const line = now.current
    if (line?.pointer.id !== event.pointerId) return
    const { pageId } = pages[line.page.index]
    const made = editor.state.getState().items.find(({ id }) => id === lastRef.current.get(pageId))
    const goesOn = made && !made.locked ? made : undefined
    const longer = goesOn && drawOn(line.page, line.points, goesOn)
    const { place, drawing: drawn } = longer ?? drawOn(line.page, line.points)!
    const id = longer ? goesOn.id : crypto.randomUUID()
    const ink = longer && goesOn.type === 'drawing' ? goesOn.props.ink : INKS[0].color
    const item: Item = { ...place, pageId, id, type: 'drawing', props: { ...drawn, ink } }
    lastRef.current = new Map(lastRef.current).set(pageId, id)
    flushSync(() => {
      editor.write(id, item, false)
      editor.select([]) // its frame would be in the way of the next line
      stop()
    })
  }

  const { page, points } = line ?? {}
  const art = page && lineArt({ type: 'drawing', props: { strokes: [points!], w: page.width, h: page.height, ink: '' } })
  return createPortal(
    <div
      ref={takeTouches}
      className="pointer-events-auto absolute inset-0 z-10 cursor-crosshair touch-none select-none"
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={(event) => now.current?.pointer.id === event.pointerId && stop()}
    >
      {art && (
        <svg
          aria-hidden
          viewBox={`0 0 ${art.w} ${art.h}`}
          fill="none"
          stroke={INKS[0].color}
          strokeWidth={art.width}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="absolute"
          style={toColumn({ x: 0, y: 0, w: page!.width, h: page!.height }, page!)}
        >
          <path d={art.path} />
        </svg>
      )}
    </div>,
    column,
  )
}
