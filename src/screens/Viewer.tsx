import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import {
  ArrowLeft,
  BriefcaseBusiness,
  Building2,
  CalendarDays,
  CaseUpper,
  Check,
  Ellipsis,
  GalleryHorizontalEnd,
  Info,
  Mail,
  Minus,
  Plus,
  Redo2,
  Signature,
  Undo2,
  UserRound,
} from 'lucide-react'
import { createStore, useStore } from 'zustand'
import { FieldDialog, type Asking } from '@/components/FieldDialog'
import { usePasswordPrompt } from '@/components/PasswordDialog'
import { SignatureDialog, type Picking } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { openEditor, type Editor } from '@/lib/edit/editor'
import { dropAt, upright, type ShownPage } from '@/lib/edit/geometry'
import { NAMES, type Content, type ItemType } from '@/lib/edit/items'
import { aspectOf, DATE_FORMATS, LINE_HEIGHT, loadTextFont, roomBelow, textOf, today } from '@/lib/edit/text'
import { INKS } from '@/lib/ink'
import { PdfView } from '@/lib/render'
import {
  getProfile,
  isPersisted,
  listSignatures,
  setThumbnail,
  updateProfile,
  type DocumentRecord,
  type NewSignature,
  type Profile,
} from '@/lib/store'
import { cn } from '@/lib/utils'
import { explain, hasFiles, openDocument } from '@/opening'
import { PlacedItems } from '@/screens/PlacedItems'
import { Properties } from '@/screens/Properties'
import { Thumbnails } from '@/screens/Thumbnails'

const REAL_SIZE = 96 / 72 // CSS pixels per PDF point at 100%
const STOPS = [25, 33, 50, 67, 75, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400]

const TEXT_SIZE = 12 // points, what most forms are set in

const percentOf = (view: PdfView) => (view.scale / REAL_SIZE) * 100

interface Shown {
  record: DocumentRecord
  signed: boolean | undefined
  view: PdfView
  editor: Editor
  count: number
}

/** What is put down where the person says, and its size in points. */
interface Placing {
  content: Content
  width: number
  height: number
  png?: Blob
}

const signatureToPlace = ({ id, kind, ink, png, width, height }: NewSignature): Placing => {
  const props = { pictureId: id, ink }
  return { content: { type: kind, props: kind === 'signature' ? { ...props, idLine: true } : props }, width, height, png }
}

const textToPlace = (content: Content): Placing => {
  const height = TEXT_SIZE * LINE_HEIGHT
  return { content, width: height * aspectOf(textOf(content) ?? ''), height }
}

// What the hint calls it.
const WHAT: Record<ItemType, string> = {
  signature: 'your signature goes',
  initials: 'your initials go',
  date: 'the date goes',
  name: 'your name goes',
  email: 'your email goes',
  company: 'your company goes',
  title: 'your title goes',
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
  const panel = useRef<HTMLElement>(null)
  const choice = useRef(0) // counts the tools chosen
  const unkept = useRef<Profile>({}) // what there was no room to save
  // A store, so what is laid over the pages moves in the same frame as they do, and nothing else is rendered again.
  const [shownPages] = useState(() => createStore<{ pages: ShownPage[] }>(() => ({ pages: [] })))
  const [picking, setPicking] = useState<Picking>()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [asking, setAsking] = useState<Asking>()
  const [askOpen, setAskOpen] = useState(false)
  const [profile, setProfile] = useState<Profile>()
  const [placing, setPlacing] = useState<Placing>() // until the person says where
  const [propertiesOpen, setPropertiesOpen] = useState(false) // in a wide window they are always there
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
        // The font too, as the width of text is measured with it.
        const [opened, known] = await Promise.all([openDocument(id, ask), getProfile().catch(() => undefined), loadTextFont()])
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
        setProfile(known)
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

  // With nothing chosen there is nothing to show in them.
  const state = shown?.editor.state
  useEffect(() => state?.subscribe(({ selected }) => !selected && setPropertiesOpen(false)), [state])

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

  const keepProfile = (change: Profile) => {
    setProfile((now) => ({ ...now, ...change }))
    // Not kept, it is of use now all the same, and goes with the next change.
    const all = (unkept.current = { ...unkept.current, ...change })
    updateProfile(all).then(
      () => unkept.current === all && (unkept.current = {}),
      () => {},
    )
  }
  const startPlacing = (next: Placing) => {
    setPlacing(next)
    scroller.current?.focus({ preventScroll: true }) // so Enter places it
  }

  /**
   * Goes on to place something: the default signature or initials, today's date, or what the profile has. Asks for
   * what isn't there yet, and to `change` it.
   */
  const choose = async (type: ItemType, change = false) => {
    setPropertiesOpen(false)
    const turn = ++choice.current
    const ink = INKS[0].color
    const stored = await getProfile().catch(() => undefined) // another tab may have changed it
    if (turn !== choice.current) return // another tool was chosen meanwhile
    const known = { ...profile, ...stored, ...unkept.current }
    setProfile(known)
    if (type === 'date') {
      const format = known.dateFormat ?? DATE_FORMATS[0]
      return startPlacing(textToPlace({ type, props: { day: today(), format, ink } }))
    }
    if (type !== 'signature' && type !== 'initials') {
      const text = known[type]
      if (text && !change) return startPlacing(textToPlace({ type, props: { text, ink } }))
      setPlacing(undefined)
      setAsking({ field: type, value: text ?? '' })
      return setAskOpen(true)
    }
    const saved = await listSignatures(type).catch(() => undefined) // one can still be made and placed
    if (turn !== choice.current) return
    const usual = saved?.find(({ isDefault }) => isDefault)
    if (usual && !change) return startPlacing(signatureToPlace(usual))
    const askName = known.name === undefined && saved?.length === 0
    setPicking({ id: crypto.randomUUID(), kind: type, saved, name: known.name ?? '', askName })
    setPlacing(undefined) // the picker says what is placed now; what was may be deleted in it
    setPickerOpen(true)
  }

  /** Gives the chosen item the focus, or the document when its page is scrolled too far away to be drawn. */
  const focusItem = () => {
    const item = view?.overlay.querySelector<HTMLElement>('[data-selected]')
    ;(item ?? scroller.current)?.focus({ preventScroll: true })
  }

  /** Puts something with its middle at a point of the window. */
  const place = (what: Placing, x: number, y: number) => {
    const { pages } = shownPages.getState()
    if (!shown || !pages.length) return
    const { content: chosen } = what
    // Its tool may have been chosen before midnight.
    const dated = chosen.type === 'date' && textToPlace({ ...chosen, props: { ...chosen.props, day: today() } })
    const { content, width, height, png } = dated || what
    const { record, view, editor } = shown
    const column = view.overlay.getBoundingClientRect()
    const middle = { top: y - column.top, left: x - column.left }
    const { page, rect } = dropAt(pages, middle, { width, height }, roomBelow(content))
    flushSync(() => {
      editor.place({ ...upright(rect, page), pageId: record.pages[page.index].pageId }, content, png)
      setPlacing(undefined)
    })
    focusItem() // so the arrow keys move it
  }
  const closeProperties = () => {
    setPropertiesOpen(false)
    focusItem()
  }
  const toggleProperties = () => {
    if (propertiesOpen) return closeProperties()
    flushSync(() => setPropertiesOpen(true))
    panel.current?.focus({ preventScroll: true })
  }
  const stopPlacing = () => {
    setPlacing(undefined)
    scroller.current?.focus({ preventScroll: true })
  }

  const onDialogClosed = () => (placing ? scroller : tool).current?.focus({ preventScroll: true })

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (error) return
    if (placing && event.key === 'Escape') return stopPlacing()
    if (placing && event.key === 'Enter' && event.target === scroller.current) {
      const { top, left, width, height } = scroller.current!.getBoundingClientRect()
      event.preventDefault()
      return place(placing, left + width / 2, top + height / 2)
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return
    const { undo, redo } = (!pickerOpen && !askOpen && shown?.editor) || {} // the signature pad has its own undo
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

  const onResize = useEffectEvent(() => {
    if (!view) return
    setPercent(percentOf(view))
    // Opening the properties takes some of the view, and what they are about stays in it.
    if (!propertiesOpen) return
    view.overlay.querySelector('[data-selected]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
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
    const resize = new ResizeObserver(() => onResize())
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
            covered={propertiesOpen}
            onChoose={(type, button) => {
              tool.current = button
              void choose(type)
            }}
          />
        )}
        <main className="relative min-h-0 min-w-0 flex-1 max-sm:order-2">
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
              signer={profile?.name ?? ''}
              placing={placing !== undefined}
              propertiesOpen={propertiesOpen}
              onProperties={toggleProperties}
              scroller={scroller}
            />
          )}
          <div role="status" className="pointer-events-none absolute inset-x-3 top-3 flex justify-center">
            {placing && !error && (
              <div className="pointer-events-auto flex animate-in items-center gap-2 rounded-lg bg-popover py-1.5 pr-1.5 pl-4 text-sm text-popover-foreground shadow-[0_16px_48px_-16px_rgb(0_0_0/0.25)] ring-1 ring-foreground/8 duration-200 ease-out fade-in-0 slide-in-from-top-2">
                <p className="text-pretty">
                  <span className="pointer-coarse:hidden">
                    Click where {WHAT[placing.content.type]}, or press Enter to put{' '}
                    {placing.content.type === 'initials' ? 'them' : 'it'} in the middle.
                  </span>
                  <span className="hidden pointer-coarse:inline">Tap where {WHAT[placing.content.type]}.</span>
                </p>
                {placing.content.type !== 'date' && (
                  <Button variant="ghost" onClick={() => void choose(placing.content.type, true)}>
                    Change
                  </Button>
                )}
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
        {shown && !error ? (
          <Properties
            ref={panel}
            view={shown.view}
            editor={shown.editor}
            pages={shown.record.pages}
            scroller={scroller}
            open={propertiesOpen}
            onClose={closeProperties}
            onFormat={(dateFormat) => keepProfile({ dateFormat })}
          />
        ) : (
          !error && <div className="w-64 shrink-0 border-l max-lg:hidden" /> // so the page doesn't move as it opens
        )}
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
        onName={(name) => keepProfile({ name })}
        onCancel={() => setPickerOpen(false)}
        onUse={(signature) => {
          setPickerOpen(false)
          setPlacing(signatureToPlace(signature))
        }}
        onClosed={onDialogClosed}
      />
      <FieldDialog
        open={askOpen}
        asking={asking}
        onCancel={() => setAskOpen(false)}
        onAnswer={(type, text) => {
          keepProfile({ [type]: text })
          setAskOpen(false)
          setPlacing(textToPlace({ type, props: { text, ink: INKS[0].color } }))
        }}
        onClosed={onDialogClosed}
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
  ['signature', Signature],
  ['initials', CaseUpper],
  ['date', CalendarDays],
] as const
// On a phone, in a second row that More opens.
const MORE = [
  ['name', UserRound],
  ['email', Mail],
  ['company', Building2],
  ['title', BriefcaseBusiness],
] as const

interface ToolsProps {
  editor: Editor
  /** The properties are open, which on a phone take their place: there is no room for both and the page. */
  covered: boolean
  onChoose: (type: ItemType, button: HTMLElement) => void
}

/** What can be put on a page: down the left side, or along the bottom on a phone. */
function Tools({ editor, covered, onChoose }: ToolsProps) {
  const mode = useStore(editor.state, (state) => state.mode)
  const [more, setMore] = useState(false)
  const look = 'h-14 flex-col gap-1 px-1 text-xs max-sm:w-1/4'
  const button = ([type, Icon]: (typeof TOOLS | typeof MORE)[number], className?: string) => (
    <Button
      key={type}
      variant="ghost"
      disabled={mode !== 'edit'}
      onClick={(event) => onChoose(type, event.currentTarget)}
      className={cn(look, className)}
    >
      <Icon className="size-5" strokeWidth={1.5} aria-hidden />
      {NAMES[type]}
    </Button>
  )
  return (
    // The second row opens above the first, so More stays under the finger.
    <div
      role="group"
      aria-label="Tools"
      className={cn(
        'flex shrink-0 border-t p-1 max-sm:flex-wrap-reverse sm:w-22 sm:flex-col sm:overflow-y-auto sm:border-t-0 sm:border-r sm:p-2 sm:[scrollbar-width:thin]',
        covered && 'max-sm:hidden',
      )}
    >
      {TOOLS.map((tool) => button(tool))}
      <Button variant="ghost" aria-expanded={more} onClick={() => setMore(!more)} className={cn(look, 'sm:hidden')}>
        <Ellipsis className="size-5" strokeWidth={1.5} aria-hidden />
        More
      </Button>
      {MORE.map((tool) => button(tool, more ? undefined : 'max-sm:hidden'))}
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
