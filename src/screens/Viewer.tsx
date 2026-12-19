import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, GalleryHorizontalEnd, Info, Minus, Plus } from 'lucide-react'
import { usePasswordPrompt } from '@/components/PasswordDialog'
import { Button } from '@/components/ui/button'
import { PdfView } from '@/lib/render'
import { isPersisted, setThumbnail, type DocumentRecord } from '@/lib/store'
import { explain, hasFiles, openDocument } from '@/opening'
import { Thumbnails } from '@/screens/Thumbnails'

const REAL_SIZE = 96 / 72 // CSS pixels per PDF point at 100%
const STOPS = [25, 33, 50, 67, 75, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400]

const percentOf = (view: PdfView) => (view.scale / REAL_SIZE) * 100

interface Shown {
  record: DocumentRecord
  signed: boolean | undefined
  view: PdfView
  count: number
}

// The picture Recent shows, made the first time a document opens.
async function keepThumbnail(view: PdfView, id: string) {
  const canvas = document.createElement('canvas')
  await view.thumbnail(1, canvas, { width: 240, height: 480 }) // the width of a card, and no page is much longer
  const picture = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve))
  if (picture) await setThumbnail(id, picture)
}

/** S2, for now to read only: the document, its pages and the zoom. */
export function Viewer({ id }: { id: string }) {
  const scroller = useRef<HTMLDivElement>(null)
  const [shown, setShown] = useState<Shown>()
  const [error, setError] = useState<string>()
  const [opening, setOpening] = useState(false)
  const [atRisk, setAtRisk] = useState(false)
  const [page, setPage] = useState(1)
  const [percent, setPercent] = useState(100)
  const [stripOpen, setStripOpen] = useState(() => window.matchMedia('(min-width: 48rem)').matches)
  const { ask, close, dialog } = usePasswordPrompt()
  const view = shown?.view

  useEffect(() => {
    let live = true
    let end = () => {}
    const open = async () => {
      setOpening(true)
      try {
        const opened = await openDocument(id, ask)
        if (!live) return void opened?.pdf.close()
        if (!opened) return window.location.replace('#/') // the password was cancelled
        const { pdf, record, isNew, locked } = opened
        end = () => void pdf.close()
        const view = new PdfView(scroller.current!, pdf, {
          maxFit: REAL_SIZE,
          onPageChange: setPage,
          onError: (error) => setError(explain(error)),
        })
        end = () => {
          view.destroy()
          void pdf.close()
        }
        setShown({ record, signed: pdf.signed, view, count: pdf.doc.numPages })
        // Said once, after the import (D12). From then on Home says it, beside the download.
        if (isNew) void isPersisted().then((persisted) => live && setAtRisk(persisted === false))
        // Recent shows an icon without one. The next open tries again, except for a PDF its password keeps private.
        if (!record.thumbnail && !locked) keepThumbnail(view, id).catch(() => {})
      } catch (error) {
        if (live) setError(explain(error))
      } finally {
        if (live) {
          close()
          setOpening(false)
        }
      }
    }
    void open()
    return () => {
      live = false
      end()
    }
  }, [id, ask, close])

  // Only Home opens a dropped file. Here the browser would open it itself, in place of OpenInk.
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

  const title = shown?.record.title
  useEffect(() => {
    if (title) document.title = `${title} · OpenInk`
    return () => void (document.title = 'OpenInk')
  }, [title])

  const zoomTo = (target: number, at?: { top: number; left: number }) => {
    if (!view) return
    const now = percentOf(view)
    // A page bigger than any screen can fit below the first stop, and may stay there.
    const wanted = Math.min(Math.max(target, Math.min(STOPS[0], now)), STOPS.at(-1)!)
    view.setZoom((view.zoom * wanted) / now, at)
    setPercent(percentOf(view))
  }
  const zoomIn = () => view && zoomTo(STOPS.find((stop) => stop > percentOf(view) + 0.5) ?? Infinity)
  const zoomOut = () => view && zoomTo(STOPS.findLast((stop) => stop < percentOf(view) - 0.5) ?? 0)
  const fit = () => {
    if (!view) return
    view.setZoom(1)
    setPercent(percentOf(view))
  }

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (error || !(event.ctrlKey || event.metaKey) || event.altKey) return
    const action = { '+': zoomIn, '=': zoomIn, '-': zoomOut, '0': fit }[event.key]
    if (!action) return
    event.preventDefault() // the browser would zoom the whole app
    action()
  })
  // Ctrl and the wheel, which is also what a trackpad pinch sends.
  const onWheel = useEffectEvent((event: WheelEvent) => {
    if (error || !event.ctrlKey || !view) return
    event.preventDefault()
    const { top, left } = scroller.current!.getBoundingClientRect()
    const delta = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? event.deltaY : event.deltaY * 16
    const factor = Math.exp(-Math.min(Math.max(delta, -20), 20) / 100)
    zoomTo(percentOf(view) * factor, { top: event.clientY - top, left: event.clientX - left })
  })

  useEffect(() => {
    if (!view) return
    const container = scroller.current!
    container.focus({ preventScroll: true }) // so the arrow and page keys scroll the document at once
    const events = new AbortController()
    const { signal } = events
    window.addEventListener('keydown', (event) => onKeyDown(event), { signal })
    container.addEventListener('wheel', (event) => onWheel(event), { signal, passive: false })
    // Runs after the view's own observer, which was made first, so it reads the new size.
    const resize = new ResizeObserver(() => setPercent(percentOf(view)))
    resize.observe(container)
    return () => {
      events.abort()
      resize.disconnect()
    }
  }, [view])

  return (
    <div className="flex h-dvh flex-col">
      <header className="flex h-14 shrink-0 items-center gap-1 border-b px-2 sm:px-3">
        <Button asChild variant="ghost">
          <a href="#/">
            <ArrowLeft className="size-5" strokeWidth={1.5} aria-hidden />
            Home
          </a>
        </Button>
        {title && (
          <h1 className="min-w-0 truncate px-2 text-sm font-medium" title={title}>
            {title}
          </h1>
        )}
      </header>

      {/* Always here, like the status below, so a notice is read out as it arrives. */}
      <div role="status" className="shrink-0">
        {shown && shown.signed !== false && !error && (
          <Notice>
            {shown.signed
              ? 'This PDF is already signed. Changing it here will break those signatures.'
              : "OpenInk couldn't check whether this PDF is already signed. If it is, changing it here will break those signatures."}
          </Notice>
        )}
        {atRisk && !error && (
          <Notice
            onDismiss={() => {
              setAtRisk(false)
              scroller.current?.focus()
            }}
          >
            This browser may clear this document if your device runs low on space. Keep your own copy of the file.
          </Notice>
        )}
      </div>

      <main className="relative min-h-0 flex-1">
        <div
          ref={scroller}
          tabIndex={0}
          role="region"
          aria-label="Document"
          className="pdf-pages size-full overflow-auto overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
        />
        {/* Always here, empty at first: a screen reader reads out a change, not what a page arrives with. */}
        <p role="status" className="sr-only">
          {opening && 'Opening…'}
        </p>
        {!shown && !error && (
          <div className="absolute inset-0 overflow-hidden p-2">
            <div className="mx-auto aspect-[1/1.414] w-full max-w-[794px] animate-pulse bg-foreground/5" />
          </div>
        )}
        {error && (
          <div className="absolute inset-0 grid place-content-center justify-items-center gap-5 bg-background p-6 text-center">
            <p role="alert" className="max-w-sm text-balance">
              {error}
            </p>
            <Button asChild variant="outline">
              <a href="#/">Back to Home</a>
            </Button>
          </div>
        )}
      </main>

      {shown && !error && (
        // The strip is above the controls but after them in the tab order, so 300 pages don't stand before the zoom.
        <footer className="flex shrink-0 flex-col-reverse border-t">
          <div className="flex h-14 items-center gap-1 px-2 sm:px-3">
            {shown.count > 1 && (
              <Button variant="ghost" aria-expanded={stripOpen} onClick={() => setStripOpen(!stripOpen)}>
                <GalleryHorizontalEnd className="size-5" strokeWidth={1.5} aria-hidden />
                Pages
              </Button>
            )}
            <p className="px-2 text-sm whitespace-nowrap text-muted-foreground tabular-nums">
              <span className="sr-only sm:not-sr-only">Page </span>
              {page} of {shown.count}
            </p>
            <div role="group" aria-label="Zoom" className="ml-auto flex items-center">
              <Button variant="ghost" size="icon" aria-label="Zoom out" title="Zoom out" onClick={zoomOut}>
                <Minus className="size-5" strokeWidth={1.5} />
              </Button>
              <Button
                variant="ghost"
                className="w-16 px-0 tabular-nums"
                aria-label={`${Math.round(percent)}%, fit the width`}
                title="Fit the width"
                onClick={fit}
              >
                {Math.round(percent)}%
              </Button>
              <Button variant="ghost" size="icon" aria-label="Zoom in" title="Zoom in" onClick={zoomIn}>
                <Plus className="size-5" strokeWidth={1.5} />
              </Button>
            </div>
          </div>
          {stripOpen && shown.count > 1 && <Thumbnails view={shown.view} count={shown.count} current={page} />}
        </footer>
      )}
      {dialog}
    </div>
  )
}

function Notice({ children, onDismiss }: { children: ReactNode; onDismiss?: () => void }) {
  return (
    <div className="flex items-start gap-2 border-b bg-primary/5 px-4 py-2.5 text-sm dark:bg-primary/10">
      <Info className="size-5 shrink-0 text-primary" strokeWidth={1.5} aria-hidden />
      <p className="text-pretty">{children}</p>
      {onDismiss && (
        <Button variant="ghost" className="-my-2 ml-auto" onClick={onDismiss}>
          OK
        </Button>
      )}
    </div>
  )
}
