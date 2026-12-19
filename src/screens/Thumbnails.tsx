import { useEffect, useRef } from 'react'
import type { PdfView } from '@/lib/render'
import { cn } from '@/lib/utils'

const PICTURE = { width: 64, height: 88 } // the w-16 and h-22 below

interface ThumbnailsProps {
  view: PdfView
  count: number
  current: number
}

/** The strip of page pictures. Each is drawn when it first scrolls near, one at a time so the open page comes first. */
// shortcut: a drawn picture is kept, at most about 90 MB for 1,000 pages at 2x; free the far ones if phones run short.
export function Thumbnails({ view, count, current }: ThumbnailsProps) {
  const list = useRef<HTMLOListElement>(null)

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
        await view.thumbnail(Number(canvas.dataset.thumbnail), canvas, PICTURE).catch(() => {}) // it stays blank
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
    for (const canvas of list.current!.querySelectorAll('canvas')) near.observe(canvas)
    return () => {
      waiting.clear()
      near.disconnect()
    }
  }, [view])

  useEffect(() => {
    list.current!.children[current - 1]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [current])

  return (
    <nav aria-label="Pages" className="border-b">
      <ol ref={list} className="flex overflow-x-auto overscroll-x-contain px-2 py-2">
        {Array.from({ length: count }, (_, index) => {
          const page = index + 1
          const isCurrent = page === current
          return (
            <li key={page} className="scroll-mx-24">
              <button
                type="button"
                aria-label={`Page ${page}`}
                aria-current={isCurrent ? 'page' : undefined}
                onClick={() => view.scrollToPage(page)}
                className="group grid justify-items-center gap-1 rounded-md p-1.5 text-xs text-muted-foreground tabular-nums outline-none focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=page]:font-medium aria-[current=page]:text-primary"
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
            </li>
          )
        })}
      </ol>
    </nav>
  )
}
