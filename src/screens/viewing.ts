import { useEffect, useState } from 'react'
import type { PdfView } from '@/lib/render'
import { setThumbnail } from '@/lib/store'
import { hasFiles } from '@/opening'

// What every screen that shows a document has in common.

export const REAL_SIZE = 96 / 72 // CSS pixels per PDF point at 100%
const STOPS = [25, 33, 50, 67, 75, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400]

/** What floats over a document. */
export const BAR =
  'pointer-events-auto flex animate-in items-center gap-2 rounded-lg bg-popover py-1.5 pr-1.5 pl-4 text-sm text-popover-foreground shadow-[0_16px_48px_-16px_rgb(0_0_0/0.25)] ring-1 ring-foreground/8 duration-200 ease-out fade-in-0 slide-in-from-top-2'

export const percentOf = (view: PdfView) => (view.scale / REAL_SIZE) * 100

export function useZoom(view?: PdfView) {
  const [percent, setPercent] = useState(100)
  const sync = () => view && setPercent(percentOf(view))
  const zoomTo = (target: number, at?: { top: number; left: number }) => {
    if (!view) return
    const now = percentOf(view)
    // A page bigger than any screen can fit below the first stop, and may stay there.
    const wanted = Math.min(Math.max(target, Math.min(STOPS[0], now)), STOPS.at(-1)!)
    view.setZoom((view.zoom * wanted) / now, at)
    sync()
  }
  return {
    percent,
    /** Once the view has another size. */
    sync,
    zoomTo,
    zoomIn: () => view && zoomTo(STOPS.find((stop) => stop > percentOf(view) + 0.5) ?? Infinity),
    zoomOut: () => view && zoomTo(STOPS.findLast((stop) => stop < percentOf(view) - 0.5) ?? 0),
    fit: () => {
      if (!view) return
      view.setZoom(1)
      sync()
    },
    /** Ctrl and the wheel, which is also what a trackpad pinch sends. */
    onWheel: (event: WheelEvent) => {
      if (!event.ctrlKey || !view) return
      event.preventDefault()
      const { top, left } = (event.currentTarget as HTMLElement).getBoundingClientRect()
      const delta = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? event.deltaY : event.deltaY * 16
      const factor = Math.exp(-Math.min(Math.max(delta, -20), 20) / 100)
      zoomTo(percentOf(view) * factor, { top: event.clientY - top, left: event.clientX - left })
    },
  }
}

/** Only Home opens a dropped file. Elsewhere the browser would open it itself, in place of OpenInk. */
export function useNoDrops() {
  useEffect(() => {
    const refuse = (event: DragEvent) => {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.dataTransfer!.dropEffect = 'none'
    }
    const events = new AbortController()
    window.addEventListener('dragover', refuse, { signal: events.signal })
    window.addEventListener('drop', refuse, { signal: events.signal })
    return () => events.abort()
  }, [])
}

export function usePageTitle(title?: string) {
  useEffect(() => {
    if (title) document.title = `${title} · OpenInk`
    return () => void (document.title = 'OpenInk')
  }, [title])
}

export async function keepThumbnail(view: PdfView, id: string) {
  const canvas = document.createElement('canvas')
  await view.thumbnail(1, canvas, { width: 240, height: 480 }) // the width of a card, and no page is much longer
  const picture = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve))
  if (picture) await setThumbnail(id, picture)
}
