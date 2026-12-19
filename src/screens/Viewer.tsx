import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { ArrowLeft, CaseUpper, Check, GalleryHorizontalEnd, Info, Minus, Plus, Redo2, Signature, Undo2 } from 'lucide-react'
import { createStore, useStore } from 'zustand'
import { usePasswordPrompt } from '@/components/PasswordDialog'
import { SignatureDialog, type Picking } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { openEditor, type Editor } from '@/lib/edit/editor'
import { dropAt, upright, type ShownPage } from '@/lib/edit/geometry'
import type { SignatureKind } from '@/lib/edit/items'
import { PdfView } from '@/lib/render'
import { getProfile, isPersisted, listSignatures, setThumbnail, type DocumentRecord, type NewSignature } from '@/lib/store'
import { cn } from '@/lib/utils'
import { explain, hasFiles, openDocument } from '@/opening'
import { PlacedItems } from '@/screens/PlacedItems'
import { Thumbnails } from '@/screens/Thumbnails'

const REAL_SIZE = 96 / 72 // CSS pixels per PDF point at 100%
const STOPS = [25, 33, 50, 67, 75, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400]

const percentOf = (view: PdfView) => (view.scale / REAL_SIZE) * 100

interface Shown {
  record: DocumentRecord
  signed: boolean | undefined
  view: PdfView
  editor: Editor
  count: number
}

// The picture Recent shows, made the first time a document opens.
async function keepThumbnail(view: PdfView, id: string) {
  const canvas = document.createElement('canvas')
  await view.thumbnail(1, canvas, { width: 240, height: 480 }) // the width of a card, and no page is much longer
  const picture = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve))
  if (picture) await setThumbnail(id, picture)
}

/** S2: the document, its pages and the zoom, and the signatures placed on it. */
export function Viewer({ id }: { id: string }) {
  const scroller = useRef<HTMLDivElement>(null)
  const tool = useRef<HTMLElement>(null) // the one last used
  // A store, so what is laid over the pages moves in the same frame as they do, and nothing else is rendered again.
  const [shownPages] = useState(() => createStore<{ pages: ShownPage[] }>(() => ({ pages: [] })))
  const [picking, setPicking] = useState<Picking>()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [placing, setPlacing] = useState<NewSignature>() // until the person says where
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
          onPagesShown: (pages) => shownPages.setState({ pages }),
          onError: (error) => setError(explain(error)),
        })
        const editor = openEditor(id)
        end = () => {
          void editor.close()
          view.destroy()
          void pdf.close()
        }
        setShown({ record, signed: pdf.signed, view, editor, count: pdf.doc.numPages })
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
  }, [id, ask, close, shownPages])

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

  /** Goes on to place the default signature or initials. Without one, or to `change` it, opens the picker. */
  const choose = async (kind: SignatureKind, change = false) => {
    const id = crypto.randomUUID()
    try {
      const [saved, profile] = await Promise.all([listSignatures(kind), getProfile()])
      const usual = saved.find(({ isDefault }) => isDefault)
      if (usual && !change) {
        setPlacing(usual)
        return scroller.current?.focus({ preventScroll: true }) // so Enter places it
      }
      setPicking({ id, kind, saved, name: profile?.name ?? '', askName: !profile && !saved.length })
    } catch {
      setPicking({ id, kind, name: '', askName: false }) // one can still be made and placed
    }
    setPlacing(undefined) // the picker says what is placed now; what was may be deleted in it
    setPickerOpen(true)
  }

  /** Puts a signature with its middle at a point of the window. */
  const place = (signature: NewSignature, x: number, y: number) => {
    const { pages } = shownPages.getState()
    if (!shown || !pages.length) return
    const { record, view, editor } = shown
    const column = view.overlay.getBoundingClientRect()
    const { page, rect } = dropAt(pages, { top: y - column.top, left: x - column.left }, signature)
    flushSync(() => {
      editor.place({ ...upright(rect, page), pageId: record.pages[page.index].pageId }, signature)
      setPlacing(undefined)
    })
    view.overlay.querySelector<HTMLElement>('[data-selected]')?.focus({ preventScroll: true }) // so the arrow keys move it
  }
  const stopPlacing = () => {
    setPlacing(undefined)
    scroller.current?.focus({ preventScroll: true })
  }

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (error) return
    if (placing && event.key === 'Escape') return stopPlacing()
    if (placing && event.key === 'Enter' && event.target === scroller.current) {
      const { top, left, width, height } = scroller.current!.getBoundingClientRect()
      event.preventDefault()
      return place(placing, left + width / 2, top + height / 2)
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return
    const { undo, redo } = (!pickerOpen && shown?.editor) || {} // the signature pad has its own undo
    const action = { '+': zoomIn, '=': zoomIn, '-': zoomOut, '0': fit, z: event.shiftKey ? redo : undo, y: redo }[
      event.key.toLowerCase()
    ]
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
            <span className="max-sm:sr-only">Home</span>
          </a>
        </Button>
        {title && (
          <h1 className="min-w-0 truncate px-2 text-sm font-medium" title={title}>
            {title}
          </h1>
        )}
        {shown && !error && <Changes editor={shown.editor} />}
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
        {shown && !error && <EditNotice editor={shown.editor} onDone={() => scroller.current?.focus()} />}
        {atRisk && !error && (
          <Notice
            action="OK"
            onAction={() => {
              setAtRisk(false)
              scroller.current?.focus()
            }}
          >
            This browser may clear this document if your device runs low on space. Keep your own copy of the file.
          </Notice>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col-reverse sm:flex-row">
        {shown && !error && (
          <Tools
            editor={shown.editor}
            onChoose={(kind, button) => {
              tool.current = button
              void choose(kind)
            }}
          />
        )}
        <main className="relative min-h-0 min-w-0 flex-1">
          <div
            ref={scroller}
            tabIndex={0}
            role="region"
            aria-label="Document"
            onClick={(event) => (placing ? place(placing, event.clientX, event.clientY) : shown?.editor.select())}
            className={cn(
              'pdf-pages size-full overflow-auto overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset',
              placing && 'cursor-crosshair',
            )}
          />
          {shown && (
            <PlacedItems
              view={shown.view}
              editor={shown.editor}
              shownPages={shownPages}
              pages={shown.record.pages}
              placing={placing !== undefined}
              scroller={scroller}
            />
          )}
          <div role="status" className="pointer-events-none absolute inset-x-3 top-3 flex justify-center">
            {placing && !error && (
              <div className="pointer-events-auto flex animate-in items-center gap-2 rounded-lg bg-popover py-1.5 pr-1.5 pl-4 text-sm text-popover-foreground shadow-[0_16px_48px_-16px_rgb(0_0_0/0.25)] ring-1 ring-foreground/8 duration-200 ease-out fade-in-0 slide-in-from-top-2">
                <p className="text-pretty">
                  <span className="pointer-coarse:hidden">
                    {placing.kind === 'initials'
                      ? 'Click where your initials go, or press Enter to put them in the middle.'
                      : 'Click where your signature goes, or press Enter to put it in the middle.'}
                  </span>
                  <span className="hidden pointer-coarse:inline">
                    {placing.kind === 'initials' ? 'Tap where your initials go.' : 'Tap where your signature goes.'}
                  </span>
                </p>
                <Button variant="ghost" onClick={() => void choose(placing.kind, true)}>
                  Change
                </Button>
                <Button variant="ghost" onClick={stopPlacing}>
                  Cancel
                </Button>
              </div>
            )}
          </div>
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
      </div>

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
      <SignatureDialog
        open={pickerOpen}
        picking={picking}
        onCancel={() => setPickerOpen(false)}
        onUse={(signature) => {
          setPickerOpen(false)
          setPlacing(signature)
        }}
        onClosed={() => (placing ? scroller : tool).current?.focus({ preventScroll: true })}
      />
    </div>
  )
}

/** Whether the changes are on the device, and undo and redo. */
function Changes({ editor }: { editor: Editor }) {
  const { mode, saved, problem, undo, redo } = useStore(editor.state)
  const [slow, setSlow] = useState(false)
  // Most saves are over before anyone could read "Saving…".
  useEffect(() => {
    if (saved) return
    const timer = setTimeout(() => setSlow(true), 300)
    return () => {
      clearTimeout(timer)
      setSlow(false)
    }
  }, [saved])
  if (mode !== 'edit') return null
  const unsaved = !saved && (problem ? 'Not saved' : slow && 'Saving…')
  return (
    <div className="ml-auto flex shrink-0 items-center">
      <p className="flex items-center gap-1.5 px-2 text-sm text-muted-foreground">
        {unsaved || (
          <>
            <Check className="size-4" strokeWidth={1.5} aria-hidden />
            <span className="max-sm:sr-only">Saved</span>
          </>
        )}
      </p>
      <Button variant="ghost" size="icon" aria-label="Undo" title="Undo" aria-disabled={!undo.length} onClick={editor.undo}>
        <Undo2 className="size-5" strokeWidth={1.5} />
      </Button>
      <Button variant="ghost" size="icon" aria-label="Redo" title="Redo" aria-disabled={!redo.length} onClick={editor.redo}>
        <Redo2 className="size-5" strokeWidth={1.5} />
      </Button>
    </div>
  )
}

/** Why the document can't be changed here, or why a change isn't saved. */
function EditNotice({ editor, onDone }: { editor: Editor; onDone: () => void }) {
  const { mode, saved, problem } = useStore(editor.state)
  if (mode === 'elsewhere') {
    return <Notice>This document is open in another tab. You can read it here, and edit it once you close the other one.</Notice>
  }
  if (!problem) return null
  if (mode === 'stopped') {
    return (
      <Notice action="Reload" onAction={() => window.location.reload()}>
        {explain(problem)}
      </Notice>
    )
  }
  const [action, run] = saved ? (['OK', editor.dismiss] as const) : (['Try again', editor.retry] as const)
  return (
    <Notice
      action={action}
      onAction={() => {
        void run()
        onDone()
      }}
    >
      {explain(problem)}
    </Notice>
  )
}

const TOOLS = [
  { kind: 'signature', name: 'Signature', Icon: Signature },
  { kind: 'initials', name: 'Initials', Icon: CaseUpper },
] as const

interface ToolsProps {
  editor: Editor
  onChoose: (kind: SignatureKind, button: HTMLElement) => void
}

/** What can be put on a page: down the left side, or along the bottom on a phone. */
function Tools({ editor, onChoose }: ToolsProps) {
  const mode = useStore(editor.state, (state) => state.mode)
  return (
    <div role="group" aria-label="Tools" className="flex shrink-0 justify-center border-t p-1 sm:w-22 sm:flex-col sm:justify-start sm:border-t-0 sm:border-r sm:p-2">
      {TOOLS.map(({ kind, name, Icon }) => (
        <Button
          key={kind}
          variant="ghost"
          disabled={mode !== 'edit'}
          onClick={(event) => onChoose(kind, event.currentTarget)}
          className="h-14 flex-col gap-1 px-2 text-xs max-sm:w-20"
        >
          <Icon className="size-5" strokeWidth={1.5} aria-hidden />
          {name}
        </Button>
      ))}
    </div>
  )
}

interface NoticeProps {
  children: ReactNode
  action?: string
  onAction?: () => void
}

function Notice({ children, action, onAction }: NoticeProps) {
  return (
    <div className="flex items-start gap-2 border-b bg-primary/5 px-4 py-2.5 text-sm dark:bg-primary/10">
      <Info className="size-5 shrink-0 text-primary" strokeWidth={1.5} aria-hidden />
      <p className="text-pretty">{children}</p>
      {action && (
        <Button variant="ghost" className="-my-2 ml-auto" onClick={onAction}>
          {action}
        </Button>
      )}
    </div>
  )
}
