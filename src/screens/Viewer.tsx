import { useEffect, useEffectEvent, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { createPortal, flushSync } from 'react-dom'
import {
  ArrowLeft,
  BriefcaseBusiness,
  Building2,
  CalendarDays,
  CaseUpper,
  Check,
  Download,
  Ellipsis,
  Eraser,
  GalleryHorizontalEnd,
  Highlighter,
  Image,
  Info,
  Mail,
  Maximize,
  Minus,
  Pencil,
  Plus,
  Redo2,
  Signature,
  Sparkles,
  Type,
  Undo2,
  UserRound,
  UsersRound,
  X,
  type LucideIcon,
} from 'lucide-react'
import { createStore, useStore, type StoreApi } from 'zustand'
import { LETTER, LETTERS, MOD, useCommands } from '@/commands'
import { FieldDialog, type Asking } from '@/components/FieldDialog'
import { FinishDialog } from '@/components/FinishDialog'
import { usePasswordPrompt } from '@/components/PasswordDialog'
import { PeopleDialog } from '@/components/PeopleDialog'
import { SendDialog } from '@/components/SendDialog'
import { SignatureDialog, type Picking } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { openEditor, type Editor, type ShowPages } from '@/lib/edit/editor'
import { dropAt, keepOn, LEAST, pageAt, pointOn, toColumn, toShown, upright, type Rect, type ShownPage } from '@/lib/edit/geometry'
import { FIELD_NAMES, HIGHLIGHTS, isBox, isWritten, nameOf, NAMES, type Asking as Person, type Content, type OwnType } from '@/lib/edit/items'
import { samePages } from '@/lib/edit/pages'
import { fitIn, isIn, openSpots, SPOT_TYPES, type PageSpot } from '@/lib/edit/spots'
import { boxFor, DATE_FORMATS, loadTextFont, roomBelow, textOf, today } from '@/lib/edit/text'
import { beside, copyBeside, onSheets, sheetsOf } from '@/lib/edit/together'
import { INKS, openPicture } from '@/lib/ink'
import { PdfView, type OpenPdf } from '@/lib/render'
import type { FieldKind } from '@/lib/request/layer'
import {
  getProfile,
  isPersisted,
  listSignatures,
  setThumbnail,
  updateProfile,
  type DocumentRecord,
  type NewSignature,
  type PageRecord,
  type Profile,
} from '@/lib/store'
import { cn } from '@/lib/utils'
import { explain, explainPhoto, finishDocument, hasFiles, makeRequest, openDocument, openPages } from '@/opening'
import { AskBar } from '@/screens/AskBar'
import { DrawOnPage } from '@/screens/DrawOnPage'
import { FormFields } from '@/screens/FormFields'
import { Ghost } from '@/screens/ItemFace'
import { PlacedItems } from '@/screens/PlacedItems'
import { Properties } from '@/screens/Properties'
import { PageTools } from '@/screens/PageTools'
import { Spots, SpotsBar, type Suggested } from '@/screens/Spots'
import { Thumbnails } from '@/screens/Thumbnails'
import type { Writing } from '@/screens/WriteText'

const REAL_SIZE = 96 / 72 // CSS pixels per PDF point at 100%
const STOPS = [25, 33, 50, 67, 75, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400]

const TEXT_SIZE = 12 // points, what most forms are set in
const MARK_SIZE = 12 // about a checkbox
const COVER_SIZE = { width: 120, height: 16 } // a few words on a line
const IMAGE_SIZE = 200 // the most, either way, as it is placed
const TOUCH_SIZE = 17 // CSS pixels: text a phone writes in smaller than 16 makes iOS zoom the whole app

const BAR =
  'pointer-events-auto flex animate-in items-center gap-2 rounded-lg bg-popover py-1.5 pr-1.5 pl-4 text-sm text-popover-foreground shadow-[0_16px_48px_-16px_rgb(0_0_0/0.25)] ring-1 ring-foreground/8 duration-200 ease-out fade-in-0 slide-in-from-top-2'

const percentOf = (view: PdfView) => (view.scale / REAL_SIZE) * 100

interface Shown {
  record: DocumentRecord
  pdf: OpenPdf
  /** It took a password. */
  locked: boolean
  view: PdfView
  editor: Editor
}

/** What is put down where the person says, and its size in points. */
interface Placing {
  content: Content
  width: number
  height: number
  png?: Blob
  /** The name of the person a field is for. */
  who?: string
}

// The tools that place a field for somebody else, while others are asked, and how large it starts out.
const FIELDS: Partial<Record<OwnType, { field: FieldKind; width: number; height: number }>> = {
  signature: { field: 'signature', width: 160, height: 40 },
  initials: { field: 'initials', width: 56, height: 28 },
  date: { field: 'date', width: 100, height: 20 },
  name: { field: 'name', width: 160, height: 20 },
  text: { field: 'text', width: 160, height: 20 },
  check: { field: 'checkbox', width: 14, height: 14 },
}

const signatureToPlace = ({ id, kind, ink, png, width, height }: NewSignature, idLine = true): Placing => {
  const props = { pictureId: id, ink }
  return { content: { type: kind, props: kind === 'signature' ? { ...props, idLine } : props }, width, height, png }
}

const textToPlace = (content: Content): Placing => {
  const { w, h } = boxFor(textOf(content) ?? '', TEXT_SIZE)
  return { content, width: w, height: h }
}

const fieldToPlace = ({ field, width, height }: NonNullable<(typeof FIELDS)[OwnType]>, { id, name, ink }: Person): Placing => {
  // A box that has to be ticked is the exception, and Properties can say so.
  return { content: { type: 'ask', props: { personId: id, field, required: field !== 'checkbox', ink } }, width, height, who: name }
}

/** A PNG or JPEG file, in its own colours. */
async function imageToPlace(file: File): Promise<Placing> {
  const canvas = await openPicture(file)
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve))
  if (!png) throw new Error('The browser made no picture')
  const longest = Math.max(canvas.width, canvas.height)
  const fit = Math.max(Math.min(72 / 96, IMAGE_SIZE / longest), LEAST / longest)
  const [width, height] = [canvas.width * fit, canvas.height * fit]
  return { content: { type: 'image', props: { pictureId: crypto.randomUUID() } }, width, height, png }
}

/** Where the pointer is, for what follows it. */
type Hover = StoreApi<{ at?: { x: number; y: number }; over: boolean }>

// What the hint calls it.
const WHAT: Record<OwnType, string> = {
  signature: 'your signature goes',
  initials: 'your initials go',
  date: 'the date goes',
  name: 'your name goes',
  email: 'your email goes',
  company: 'your company goes',
  title: 'your title goes',
  text: 'your text goes',
  check: 'the check goes',
  cross: 'the cross goes',
  whiteout: 'the whiteout goes',
  highlight: 'the highlight goes',
  image: 'the image goes',
  drawing: 'the drawing goes',
}

const goes = (content: Content) => (content.type === 'ask' ? `the ${nameOf(content).toLowerCase()} goes` : WHAT[content.type])

/** The page in view, and how many points down it the middle of the view is, which can be above or below it. */
function placeIn({ view, record }: Shown, { scrollTop, clientHeight }: HTMLElement) {
  const middle = scrollTop + clientHeight / 2
  const index = Math.max(view.page - 1, 0)
  const { top, height } = view.layout.boxes[index]
  return { index, pageId: record.pages[index].pageId, down: ((middle - top) / height) * (view.paperOf(index)?.height ?? 0) }
}

/** Shows the page that is new or turned, or else the one that was in view before, wherever it is now. */
function goBackTo({ index, pageId, down }: ReturnType<typeof placeIn>, before: readonly PageRecord[], { record: { pages }, view }: Shown) {
  const changed = pages.findIndex((page) => !before.some((other) => other.pageId === page.pageId && other.rotation === page.rotation))
  if (changed >= 0) return view.scrollToPage(changed + 1)
  const at = pages.findIndex((page) => page.pageId === pageId)
  if (at >= 0) view.scrollToPage(at + 1, down)
  else view.scrollToPage(index + 1) // it is deleted, so the one that took its place
}

// The picture Recent shows, made the first time a document opens, and again for another page 1.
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
  // A press on a tool, which a drag makes a choice of it.
  const rail = useRef<{ type: OwnType; button: HTMLElement; x: number; y: number; moved: boolean; what?: Promise<Placing | undefined>; turn?: number }>(undefined)
  const toolClick = useRef(true) // false for the click that ends a drag
  const [hover] = useState<Hover>(() => createStore(() => ({ over: false })))
  const [carried, setCarried] = useState<Placing>() // dragged from a tool
  const unkept = useRef<Profile>({}) // what there was no room to save
  // A store, so what is laid over the pages moves in the same frame as they do, and nothing else is rendered again.
  const [shownPages] = useState(() => createStore<{ pages: ShownPage[] }>(() => ({ pages: [] })))
  const [picking, setPicking] = useState<Picking>()
  const [pickerOpen, setPickerOpen] = useState(false)
  const [asking, setAsking] = useState<Asking>()
  const [askOpen, setAskOpen] = useState(false)
  const [finishOpen, setFinishOpen] = useState(false)
  const [forOthers, setForOthers] = useState(false) // the tools place fields for others
  const [who, setWho] = useState<string>() // whose, or the first person's
  const [peopleOpen, setPeopleOpen] = useState(false)
  const [sendOpen, setSendOpen] = useState(false)
  const askButton = useRef<HTMLButtonElement>(null)
  const finishButton = useRef<HTMLButtonElement>(null)
  const [profile, setProfile] = useState<Profile>()
  const [placing, setPlacing] = useState<Placing>() // until the person says where
  const [writing, setWriting] = useState<Writing>()
  const [drawing, setDrawing] = useState(false)
  const lastDrawing = useRef<ReadonlyMap<string, string>>(new Map())
  const imageInput = useRef<HTMLInputElement>(null)
  const imageTurn = useRef(0) // the choice the file is for
  const [badImage, setBadImage] = useState<string>()
  // A cover drawn to size with the mouse, from one corner to the other. `done` until the click that ends it.
  const stretch = useRef<{ page: ShownPage; from: { x: number; y: number }; rect?: Rect; done?: boolean }>(undefined)
  const [stretched, setStretched] = useState<{ page: ShownPage; rect: Rect }>()
  const [suggested, setSuggested] = useState<Suggested>()
  const [looking, setLooking] = useState(false) // for spots; what the last look found stays till this one is done
  const [suggesting, setSuggesting] = useState(false) // what was suggested is kept, as Finish says what is still empty
  const search = useRef(0) // counts the looks for spots
  // Set while a dialog asks for what goes in a spot, with the answer. It goes on once the dialog has gone.
  const answer = useRef<{ what?: Placing | 'skip'; resolve: (what?: Placing | 'skip') => void }>(undefined)
  const [propertiesOpen, setPropertiesOpen] = useState(false) // in a wide window they are always there
  const [shown, setShown] = useState<Shown>()
  const [error, setError] = useState<string>()
  const [opening, setOpening] = useState(false)
  const [atRisk, setAtRisk] = useState(false)
  const [incomplete, setIncomplete] = useState<{ page?: number }>() // something couldn't be shown, on this page if it is known
  const dismissed = useRef(false) // that notice, which isn't given again when the pages change
  const [page, setPage] = useState(1)
  const [percent, setPercent] = useState(100)
  const [stripOpen, setStripOpen] = useState<boolean>()
  const { ask, close, dialog } = usePasswordPrompt()
  const view = shown?.view

  /** Finds the spots of every page. Undefined when it is no longer wanted. */
  const look = async ({ view, record, pdf }: Shown) => {
    const run = ++search.current
    setLooking(true)
    const [spots, unread]: [PageSpot[], number[]] = [[], []]
    for (const [index, { pageId }] of record.pages.entries()) {
      const page = index + 1
      try {
        const { spots: all, paper } = await view.spotsOn(index)
        const fields = pdf.form.fields.filter((field) => field.page === index) // which are filled in where they are
        const found = all.map((spot, n) => ({ ...spot, id: `${pageId} ${n}`, pageId, page, paper }))
        spots.push(...found.filter((spot) => !fields.some((field) => isIn(field, spot))))
      } catch {
        unread.push(page)
      }
      if (run !== search.current) return undefined
    }
    setSuggested({ spots, unread })
    setLooking(false)
    return spots
  }

  // What was found on the last pages is out of place on these.
  const onSwap = useEffectEvent((now: Shown) => {
    if (!suggested && !looking) return
    setSuggested(undefined)
    void look(now)
  })

  useEffect(() => {
    let live = true
    let end = () => {}
    let failed = false
    const open = async () => {
      setOpening(true)
      try {
        // The font too, as the width of text is measured with it.
        const [opened, known] = await Promise.all([openDocument(id, ask), getProfile().catch(() => undefined), loadTextFont()])
        if (!live) return void opened?.pdf.close()
        if (!opened) return window.location.replace('#/') // the password was cancelled
        const { pdf, record, isNew, locked } = opened
        end = () => void pdf.close()
        const viewOf = (pdf: OpenPdf) =>
          new PdfView(scroller.current!, pdf, {
            maxFit: REAL_SIZE,
            onPageChange: setPage,
            onPagesShown: (pages) => shownPages.setState({ pages }),
            onError: (error) => {
              failed = true
              setError(explain(error))
            },
            onIncomplete: (page) => !dismissed.current && setIncomplete({ page }),
          })
        let now: Shown
        const showPages: ShowPages = async (pages, files, change) => {
          const { pdf, locked } = await openPages(id, pages, files, ask).finally(close)
          if (!live || failed) {
            change() // it can be shown, so it is kept
            return void pdf.close()
          }
          // All at once, as what is placed is drawn by where its page is.
          const before = now
          flushSync(() => {
            const at = placeIn(before, scroller.current!)
            change()
            before.view.destroy()
            void before.pdf.close()
            setIncomplete(undefined)
            const view = viewOf(pdf)
            view.setZoom(before.view.zoom)
            now = { ...before, record: { ...before.record, pages }, pdf, locked, view }
            goBackTo(at, before.record.pages, now)
            setShown(now)
            setPercent(percentOf(view))
            onSwap(now)
          })
          if (!locked && !samePages(pages.slice(0, 1), before.record.pages.slice(0, 1))) keepThumbnail(now.view, id).catch(() => {})
        }
        const view = viewOf(pdf)
        const editor = openEditor(id, record.pages, showPages)
        now = { record, pdf, locked, view, editor }
        end = () => {
          ++search.current // nothing is found, or filled in, in a document that is closed
          ++choice.current
          answer.current = undefined
          void editor.close()
          now.view.destroy()
          void now.pdf.close()
        }
        setProfile(known)
        setShown(now)
        setStripOpen((open) => open ?? (record.pages.length > 1 && window.matchMedia('(min-width: 48rem)').matches))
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
  useEffect(
    () =>
      state?.subscribe(({ selected, mode, people }, before) => {
        if (!selected.length) setPropertiesOpen(false)
        // A field in hand may be for somebody who is no longer asked.
        if (people !== before.people) setPlacing((now) => (now?.content.type === 'ask' ? undefined : now))
        if (mode !== 'edit') {
          setWriting(undefined)
          setDrawing(false)
          stretch.current = undefined
          setStretched(undefined)
        }
      }),
    [state],
  )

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

  const ink = profile?.ink ?? INKS[0].color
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
   * What to place: the default signature or initials, today's date, or what the profile has. Asks for what isn't there
   * yet, and to `change` it, and then gives nothing: what is made there is placed as a click on its tool would.
   */
  const choose = async (type: OwnType, change = false, skips = false): Promise<Placing | undefined> => {
    setPropertiesOpen(false)
    setDrawing(false)
    const turn = ++choice.current
    const field = forOthers && FIELDS[type]
    if (field) {
      const { people } = shown!.editor.state.getState()
      const person = people.find(({ id }) => id === who) ?? people.at(0)
      if (person) return fieldToPlace(field, person)
      setPlacing(undefined)
      return void setPeopleOpen(true) // an undo can take everybody off the list
    }
    if (type === 'drawing') {
      setPlacing(undefined)
      lastDrawing.current = new Map()
      return void setDrawing(true)
    }
    if (type === 'image') {
      setPlacing(undefined)
      setBadImage(undefined)
      imageTurn.current = turn
      return void imageInput.current?.click()
    }
    if (type === 'whiteout') return { content: { type, props: { ink: '#ffffff' } }, ...COVER_SIZE }
    if (type === 'highlight') return { content: { type, props: { ink: HIGHLIGHTS[0].color } }, ...COVER_SIZE }
    if (type === 'text') return textToPlace({ type, props: { text: NAMES.text, ink } }) // what is typed takes its place
    if (type === 'check' || type === 'cross') return { content: { type, props: { ink } }, width: MARK_SIZE, height: MARK_SIZE }
    const stored = await getProfile().catch(() => undefined) // another tab may have changed it
    if (turn !== choice.current) return // another tool was chosen meanwhile
    const known = { ...profile, ...stored, ...unkept.current }
    setProfile(known)
    if (type === 'date') {
      const format = known.dateFormat ?? DATE_FORMATS[0]
      return textToPlace({ type, props: { day: today(), format, ink } })
    }
    if (type !== 'signature' && type !== 'initials') {
      const text = known[type]
      if (text && !change) return textToPlace({ type, props: { text, ink } })
      setPlacing(undefined)
      setAsking({ field: type, value: text ?? '', skips })
      return void setAskOpen(true)
    }
    const saved = await listSignatures(type).catch(() => undefined) // one can still be made and placed
    if (turn !== choice.current) return
    const usual = saved?.find(({ isDefault }) => isDefault)
    if (usual && !change) return signatureToPlace(usual, known.idLine)
    const askName = known.name === undefined && saved?.length === 0
    setPicking({ id: crypto.randomUUID(), kind: type, saved, name: known.name ?? '', initials: known.initials, ink, askName, skips })
    setPlacing(undefined) // the picker says what is placed now; what was may be deleted in it
    setPickerOpen(true)
  }
  const chooseImage = async (file: File) => {
    const turn = imageTurn.current
    try {
      const what = await imageToPlace(file)
      if (turn === choice.current) startPlacing(what)
    } catch (error) {
      if (turn === choice.current) setBadImage(explainPhoto(error))
    }
  }
  const chooseToPlace = (type: OwnType, change = false) => void choose(type, change).then((what) => what && startPlacing(what))

  /** Gives a chosen item the focus, or the document when none is drawn. */
  const focusItem = () => {
    const item = view?.overlay.querySelector<HTMLElement>('[data-selected]')
    ;(item ?? scroller.current)?.focus({ preventScroll: true })
  }

  /** Zooms in on a phone until text this many points high can be written in. A point of the window stays where it is. */
  const bringUp = (size: number, { x, y }: { x: number; y: number }) => {
    const { top, left } = scroller.current!.getBoundingClientRect()
    const readable = (TOUCH_SIZE / (size * REAL_SIZE)) * 100
    const small = view && percentOf(view) < readable && window.matchMedia('(pointer: coarse)').matches
    if (small) zoomTo(readable, { top: y - top, left: x - left })
  }

  /** Opens a box to write in on the page. What it is for is at a point of the window. */
  const write = (what: Writing, at: { x: number; y: number }) => {
    bringUp(what.size, at)
    flushSync(() => {
      setPlacing(undefined)
      setWriting(what)
    })
  }

  /** Puts something with its middle at a point of the window. */
  const place = (what: Placing, x: number, y: number) => {
    const { pages } = shownPages.getState()
    if (!shown || !pages.length || shown.editor.state.getState().mode === 'arranging') return
    const { content: chosen } = what
    // Its tool may have been chosen before midnight.
    const dated = chosen.type === 'date' && textToPlace({ ...chosen, props: { ...chosen.props, day: today() } })
    const { content, width, height, png } = dated || what
    const { record, view, editor } = shown
    const column = view.overlay.getBoundingClientRect()
    const middle = { top: y - column.top, left: x - column.left }
    const below = roomBelow(content)
    const { page, rect: dropped } = dropAt(pages, middle, { width, height }, below)
    const pageId = record.pages[page.index].pageId
    if (content.type === 'text') {
      editor.select([])
      const blank = { ...content, props: { ...content.props, text: '' } }
      return write({ id: crypto.randomUUID(), pageId, content: blank, x: dropped.x, y: dropped.y, size: TEXT_SIZE }, { x, y })
    }
    const others = editor.state.getState().items.filter((item) => item.pageId === pageId)
    let rect = dropped
    if (content.type === 'ask') {
      // No two fields may overlap, so one that would goes under what is there.
      const fields = others.filter(({ type }) => type === 'ask').map((item) => toShown(item, page))
      const over = ({ x, y, w, h }: Rect) => fields.find((one) => x < one.x + one.w && one.x < x + w && y < one.y + one.h && one.y < y + h)
      for (let tries = 0, under = over(rect); tries < 20 && under; tries++, under = over(rect)) rect = keepOn(page, { ...rect, y: under.y + under.h + 4 })
    } else {
      // Exactly on top of another, it would look as if nothing happened, and print twice.
      const places = others.map((item) => toShown(item, page))
      const taken = (rect: Rect) => places.some(({ x, y }) => Math.abs(x - rect.x) < 0.5 && Math.abs(y - rect.y) < 0.5)
      for (let tries = 0; tries < 20 && taken(rect); tries++) rect = beside(page, rect, below)
    }
    putDown(page, rect, content, png)
  }
  const putDown = (page: ShownPage, rect: Rect, content: Content, png?: Blob) => {
    if (!shown) return
    flushSync(() => {
      shown.editor.place({ ...upright(rect, page), pageId: shown.record.pages[page.index].pageId }, content, png)
      setPlacing(undefined)
    })
    focusItem() // so the arrow keys move it
  }

  // Pressing and dragging with a cover or a field in hand draws it to size, as in any drawing app. A finger scrolls.
  const cover = placing && isBox(placing.content) ? placing.content : undefined
  const inColumn = (event: PointerEvent) => {
    const { top, left } = view!.overlay.getBoundingClientRect()
    return { top: event.clientY - top, left: event.clientX - left }
  }
  const stretching = {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      stretch.current = undefined
      // A press on the scroller itself is on its scrollbar, or beside the pages.
      if (!cover || event.button !== 0 || event.pointerType === 'touch' || event.target === event.currentTarget) return
      const at = inColumn(event)
      const page = pageAt(shownPages.getState().pages, at)
      if (!page) return
      event.currentTarget.setPointerCapture(event.pointerId)
      stretch.current = { page, from: pointOn(page, at) }
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const now = stretch.current
      if (!now || now.done || !cover) return
      const { page, from } = now
      const { x, y } = pointOn(page, inColumn(event))
      const [w, h] = [Math.abs(x - from.x), Math.abs(y - from.y)]
      if (!now.rect && (Math.hypot(w, h) * page.box.width) / page.width <= 3) return // a hand that shakes in a click
      now.rect = keepOn(page, { x: Math.min(x, from.x), y: Math.min(y, from.y), w: Math.max(w, LEAST), h: Math.max(h, LEAST) })
      setStretched({ page, rect: now.rect })
    },
    onPointerUp: () => {
      const now = stretch.current
      setStretched(undefined)
      if (!now?.rect || !cover) return
      now.done = true
      putDown(now.page, now.rect, cover)
    },
    onPointerCancel: () => {
      stretch.current = undefined
      setStretched(undefined)
    },
  }
  const placeInMiddle = (what: Placing) => {
    const { top, left, width, height } = scroller.current!.getBoundingClientRect()
    place(what, left + width / 2, top + height / 2)
  }

  /** As choose, but waits for what is asked for: undefined where the person cancels, or chooses another tool meanwhile. */
  const askFor = async (type: OwnType, skips: boolean): Promise<Placing | 'skip' | undefined> => {
    const chosen = choose(type, false, skips)
    const turn = choice.current
    const what = await chosen
    if (what || turn !== choice.current) return what
    return new Promise((resolve) => (answer.current = { resolve }))
  }

  /** Fills in these spots as one step, asking once for each thing that isn't known yet. */
  const fill = async (spots: PageSpot[]) => {
    if (!shown) return
    const { editor, view } = shown
    const types = SPOT_TYPES.filter((type) => spots.some((spot) => spot.type === type))
    const known = new Map<OwnType, Placing>()
    for (const type of types) {
      const what = await askFor(type, types.length > 1)
      if (!what) return
      if (what !== 'skip') known.set(type, what)
    }
    const ghosts = () => [...view.overlay.querySelectorAll<HTMLElement>('[data-spot]')]
    const at = ghosts().findIndex((ghost) => ghost.dataset.spot === spots[0].id)
    flushSync(() =>
      editor.placeAll(
        openSpots(spots, editor.state.getState().items).flatMap((spot) => {
          const what = known.get(spot.type)
          if (!what) return []
          const { content, rect } = fitIn(spot, what.content, what)
          return [{ place: { ...upright(rect, spot.paper), pageId: spot.pageId }, content, png: what.png }]
        }),
      ),
    )
    // The one pressed is gone, so on to the next.
    const left = ghosts()
    ;(left[Math.min(Math.max(at, 0), left.length - 1)] ?? scroller.current)?.focus({ preventScroll: true })
  }

  const suggest = async () => {
    if (!shown) return
    if (suggesting) return stopSuggesting()
    ++choice.current
    setPlacing(undefined)
    setDrawing(false)
    setPropertiesOpen(false)
    setSuggesting(true)
    const { view, editor } = shown
    const show = (spots: PageSpot[]) => {
      const first = openSpots(spots, editor.state.getState().items)[0]
      if (first) view.scrollToPage(first.page, first.rect.y)
    }
    if (suggested && !suggested.unread.length) return show(suggested.spots)
    const spots = await look(shown)
    if (spots) show(spots)
  }
  const stopSuggesting = () => {
    ++search.current
    setSuggesting(false)
    setLooking(false)
    scroller.current?.focus({ preventScroll: true })
  }

  /** Whether a point of the window is on an element. */
  const isOn = (element: Element | null, x: number, y: number) => {
    const box = element?.getBoundingClientRect()
    return !!box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
  }
  // Pressing a tool and dragging chooses it, and places it where it is let go (D54).
  const fromTool = {
    onPointerDown: (event: PointerEvent<HTMLElement>, type: OwnType) => {
      toolClick.current = true
      if (event.button !== 0 || !event.isPrimary) return
      rail.current = { type, button: event.currentTarget, x: event.clientX, y: event.clientY, moved: false }
      event.currentTarget.setPointerCapture(event.pointerId) // a mouse that leaves it at once is still followed
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const now = rail.current
      if (!now) return
      const [x, y] = [event.clientX, event.clientY]
      if (!now.moved) {
        if (Math.hypot(x - now.x, y - now.y) <= 3) return
        now.moved = true
        toolClick.current = false
        tool.current = now.button
        setPlacing(undefined)
        now.what = choose(now.type)
        now.turn = choice.current
        void now.what.then((what) => {
          if (rail.current !== now || now.turn !== choice.current) return
          if (what) setCarried(what)
          else rail.current = undefined // the question or the picker is open, as for a click
        })
      }
      hover.setState({ at: { x, y }, over: isOn(scroller.current, x, y) })
    },
    onPointerUp: async (event: PointerEvent<HTMLElement>) => {
      const now = rail.current
      rail.current = undefined
      if (!now?.moved) return
      stopCarrying()
      const [x, y] = [event.clientX, event.clientY]
      const onTool = isOn(now.button, x, y)
      if (!onTool && !isOn(scroller.current, x, y)) return void ++choice.current
      const what = await now.what
      if (!what || now.turn !== choice.current) return
      if (onTool) startPlacing(what)
      else place(what, x, y)
    },
    onPointerCancel: () => {
      if (rail.current?.moved) cancelCarrying()
      rail.current = undefined
    },
  }
  const stopCarrying = () => {
    setCarried(undefined)
    hover.setState({ at: undefined })
  }
  const cancelCarrying = () => {
    rail.current = undefined
    ++choice.current
    stopCarrying()
  }

  /** Goes over to placing fields for others, once somebody is asked. */
  const askOthers = () => {
    if (!shown || shown.editor.state.getState().mode !== 'edit') return
    if (!shown.editor.state.getState().people.length) return setPeopleOpen(true)
    ++choice.current
    ++search.current
    setPlacing(undefined)
    setDrawing(false)
    setSuggesting(false)
    setLooking(false)
    setPropertiesOpen(false)
    setForOthers(true)
    scroller.current?.focus({ preventScroll: true })
  }
  const stopAsking = () => {
    ++choice.current
    setPlacing(undefined)
    setForOthers(false)
    scroller.current?.focus({ preventScroll: true })
  }
  /** Chooses these items, and goes to the page of the first. */
  const showItems = (ids: string[]) => {
    if (!shown) return
    const { editor, record, view } = shown
    const first = editor.state.getState().items.find(({ id }) => id === ids[0])
    editor.select(ids)
    if (first) view.scrollToPage(record.pages.findIndex(({ pageId }) => pageId === first.pageId) + 1)
  }

  /** What is chosen, placed again a little beside where it is. */
  const duplicate = () => {
    if (!shown) return
    const { editor, view, record } = shown
    const { items, selected } = editor.state.getState()
    const chosen = items.filter(({ id }) => selected.includes(id))
    if (!chosen.length) return
    flushSync(() => editor.duplicate(copyBeside(onSheets(chosen, sheetsOf(view.laidOut(), record.pages)))))
    focusItem()
  }
  const chooseAll = () => {
    if (!shown) return
    const { editor } = shown
    flushSync(() => editor.select(editor.state.getState().items.flatMap(({ id, locked }) => (locked ? [] : [id]))))
    focusItem()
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

  const stopDrawing = () => {
    setDrawing(false)
    scroller.current?.focus({ preventScroll: true })
  }

  const onDialogClosed = () => {
    const asked = answer.current
    answer.current = undefined
    ;(placing || asked ? scroller : tool).current?.focus({ preventScroll: true })
    asked?.resolve(asked.what)
  }
  const skip = () => {
    if (answer.current) answer.current.what = 'skip'
  }
  /** Takes what a dialog gives: to a spot, if it was asked for there, or else to where the person says. */
  const take = (what: Placing) => {
    if (answer.current) answer.current.what = what
    else setPlacing(what)
  }

  /** Chooses a tool with no place in mind: its content goes in the middle of the view. */
  const placeByName = (type: OwnType) => {
    tool.current = scroller.current
    void choose(type).then((what) => what && placeInMiddle(what))
  }

  useCommands(() => {
    if (!shown || error) return []
    const { editor } = shown
    const { mode, undo, redo } = editor.state.getState()
    const inDocument = (run: () => void) => () => {
      scroller.current?.focus({ preventScroll: true })
      run()
    }
    return [
      ...(mode === 'edit'
        ? [
            ...TOOLS.filter(({ type }) => !forOthers || FIELDS[type]).map(({ type, icon }) => ({ name: NAMES[type], icon, keys: LETTER[type], run: inDocument(() => placeByName(type)) })),
            ...(forOthers
              ? [
                  { name: 'People who sign', icon: UsersRound, run: () => setPeopleOpen(true) },
                  { name: 'Send for signing', icon: Mail, run: () => setSendOpen(true) },
                ]
              : [
                  { name: 'Suggested spots', icon: Sparkles, run: inDocument(() => void suggest()) },
                  { name: 'Ask others to sign', icon: UsersRound, run: askOthers },
                ]),
            ...(undo.length ? [{ name: 'Undo', icon: Undo2, keys: `${MOD}Z`, run: inDocument(editor.undo) }] : []),
            ...(redo.length ? [{ name: 'Redo', icon: Redo2, keys: `${MOD}Y`, run: inDocument(editor.redo) }] : []),
            { name: 'Finish and download', icon: Download, run: () => setFinishOpen(true) },
          ]
        : []),
      { name: 'Zoom in', icon: Plus, keys: `${MOD}+`, run: inDocument(zoomIn) },
      { name: 'Zoom out', icon: Minus, keys: `${MOD}-`, run: inDocument(zoomOut) },
      { name: 'Fit the width', icon: Maximize, keys: `${MOD}0`, run: inDocument(fit) },
    ]
  })

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (error) return
    if (rail.current?.moved && event.key === 'Escape') return cancelCarrying()
    if (placing && event.key === 'Escape') {
      stretch.current = undefined
      setStretched(undefined)
      return stopPlacing()
    }
    if (drawing && event.key === 'Escape') return stopDrawing()
    if (placing && event.key === 'Enter' && event.target === scroller.current) {
      event.preventDefault()
      return placeInMiddle(placing)
    }
    const target = event.target instanceof Element ? event.target : undefined
    // The signature pad has its own undo, and a menu its own keys.
    const editing = !pickerOpen && !askOpen && !finishOpen && !peopleOpen && !sendOpen && !target?.closest('[role=menu]') && shown?.editor.state.getState().mode === 'edit'
    const command = event.ctrlKey || event.metaKey
    // In the document, not in a field or a dialog (WCAG 2.1.4).
    const typing = target?.matches('input, textarea, select, [contenteditable]')
    const letter = !command && !event.altKey && !event.repeat && editing && !typing && scroller.current?.contains(target ?? null)
    const type = letter && LETTERS[event.key.toLowerCase()]
    if (type && (!forOthers || FIELDS[type])) {
      event.preventDefault()
      return placeByName(type)
    }
    if (!command || event.altKey) return
    // Text being written has the browser's own undo.
    const { undo, redo } = (editing && !target?.matches('[data-writing]') && shown?.editor) || {}
    const key = event.key.toLowerCase()
    if (key === 'd' && !typing) event.preventDefault() // the browser would keep a bookmark
    const action = {
      '+': zoomIn,
      '=': zoomIn,
      '-': zoomOut,
      '0': fit,
      z: event.shiftKey ? redo : undo,
      y: redo,
      d: editing && !typing && !event.repeat ? duplicate : undefined,
      a: editing && !typing ? chooseAll : undefined,
    }[key]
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
    // So the arrow and page keys scroll the document at once. Not away from the page tools.
    if (document.activeElement === document.body) container.focus({ preventScroll: true })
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

  const pageTools = shown && { view: shown.view, editor: shown.editor, pages: shown.record.pages, current: page, documentId: id, ask, onAsked: close }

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
        {shown && !error && (
          <Changes editor={shown.editor}>
            {!forOthers && (
              <Button ref={askButton} variant="outline" className="ml-1 max-md:px-2 pointer-coarse:min-w-11" title="Ask others to sign" onClick={askOthers}>
                <UsersRound className="size-5" strokeWidth={1.5} aria-hidden />
                <span className="max-md:sr-only">Ask others to sign</span>
              </Button>
            )}
            <Button
              ref={finishButton}
              className="ml-1"
              onClick={() => shown.editor.state.getState().mode === 'edit' && (forOthers ? setSendOpen : setFinishOpen)(true)}
            >
              {forOthers ? 'Send' : 'Finish'}
            </Button>
          </Changes>
        )}
      </header>

      {/* Always here, like the status below, so a notice is read out as it arrives. */}
      <div role="status" className="shrink-0">
        {shown?.pdf.removes.includes('signatures') && !error && (
          <Notice>This PDF is already signed. Changing it here will break those signatures.</Notice>
        )}
        {shown?.pdf.removes.includes('xfa') && !error && (
          <Notice>This PDF has an XFA form, a kind that few apps can show. OpenInk leaves it out, so check that nothing is missing before you sign.</Notice>
        )}
        {shown?.pdf.form.partly && !error && <Notice>Some fields on this form can't be filled in here. You can put text on top of them instead.</Notice>}
        {incomplete && !error && (
          <Notice
            action="OK"
            onAction={() => {
              dismissed.current = true
              setIncomplete(undefined)
              scroller.current?.focus()
            }}
          >
            OpenInk can't show everything in this PDF. Something is missing from{' '}
            {incomplete.page ? `page ${incomplete.page}, and maybe from others` : 'one or more pages'}. Check it in another app
            before you sign.
          </Notice>
        )}
        {shown && !error && <EditNotice editor={shown.editor} onDone={() => scroller.current?.focus()} />}
        {badImage && !error && (
          <Notice
            action="OK"
            onAction={() => {
              setBadImage(undefined)
              scroller.current?.focus()
            }}
          >
            {badImage}
          </Notice>
        )}
        {atRisk && !error && (
          <Notice
            action="OK"
            onAction={() => {
              setAtRisk(false)
              scroller.current?.focus()
            }}
          >
            This browser may clear this document if your device runs low on space.{' '}
            <a href="#/settings/data" className="rounded-xs underline underline-offset-4 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
              Make a backup
            </a>{' '}
            when you're done.
          </Notice>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col-reverse sm:flex-row">
        {shown && !error && (
          <Tools
            editor={shown.editor}
            covered={propertiesOpen}
            forOthers={forOthers}
            onChoose={(type, button, keyboard) => {
              if (!keyboard && !toolClick.current) return void (toolClick.current = true)
              tool.current = button
              chooseToPlace(type)
            }}
            suggesting={suggesting}
            onSuggest={() => void suggest()}
            dragging={fromTool}
          />
        )}
        <main className="relative min-h-0 min-w-0 flex-1 max-sm:order-2">
          <div
            ref={scroller}
            tabIndex={0}
            role="region"
            aria-label="Document"
            {...stretching}
            onClick={(event) => {
              if (stretch.current?.done) return void (stretch.current = undefined)
              if (placing) place(placing, event.clientX, event.clientY)
              else shown?.editor.select([])
            }}
            onPointerMove={(event) => {
              stretching.onPointerMove(event)
              if (placing && event.pointerType !== 'touch') hover.setState({ at: { x: event.clientX, y: event.clientY }, over: true })
            }}
            onPointerLeave={() => !rail.current && hover.setState({ at: undefined })}
            className={cn(
              'pdf-pages isolate size-full overflow-auto overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset',
              placing && 'cursor-crosshair',
            )}
          />
          {shown && (
            <PlacedItems
              view={shown.view}
              editor={shown.editor}
              shownPages={shownPages}
              pages={shown.record.pages}
              snaps={profile?.snap ?? true}
              signer={profile?.name ?? ''}
              placing={drawing || (placing ?? carried) !== undefined} // its bar would be in the way
              writing={writing}
              onWrite={write}
              onWritten={() => setWriting(undefined)}
              propertiesOpen={propertiesOpen}
              onProperties={toggleProperties}
              focusItem={focusItem}
              onDuplicate={duplicate}
              scroller={scroller}
            >
              {shown.pdf.form.fields.length > 0 && (
                <FormFields
                  view={shown.view}
                  editor={shown.editor}
                  fields={shown.pdf.form.fields}
                  shownPages={shownPages}
                  placing={drawing || (placing ?? carried) !== undefined}
                  onWriting={bringUp}
                  scroller={scroller}
                />
              )}
            </PlacedItems>
          )}
          {shown && drawing && !error && (
            <DrawOnPage ink={ink} editor={shown.editor} column={shown.view.overlay} pages={shown.record.pages} lastRef={lastDrawing} {...{ shownPages }} />
          )}
          {shown && suggesting && suggested && !looking && !placing && !carried && !drawing && !error && (
            <Spots editor={shown.editor} shownPages={shownPages} overlay={shown.view.overlay} spots={suggested.spots} onFill={(spots) => void fill(spots)} />
          )}
          {shown &&
            stretched &&
            cover &&
            createPortal(
              <div
                aria-hidden
                className={cn('absolute z-10 outline outline-paper-accent forced-color-adjust-none', cover.type === 'highlight' && 'mix-blend-multiply')}
                style={{ ...toColumn(stretched.rect, stretched.page), backgroundColor: cover.type === 'ask' ? '#fff' : cover.props.ink }}
              />,
              shown.view.overlay,
            )}
          {shown && !stretched && (carried ?? placing) && (
            <Following
              what={(carried ?? placing)!}
              onlyOver={!carried}
              {...{ hover, shownPages }}
              column={shown.view.overlay}
              signer={profile?.name ?? ''}
            />
          )}
          <div role="status" className="pointer-events-none absolute inset-x-3 top-3 flex justify-center">
            {drawing && !error && (
              <div className={BAR}>
                <p className="text-pretty">
                  Draw on the page.<span className="pointer-coarse:hidden"> Undo takes back the last line.</span>
                </p>
                <Button variant="ghost" onClick={stopDrawing}>
                  Done
                </Button>
              </div>
            )}
            {shown && suggesting && !placing && !drawing && !error && (
              <SpotsBar editor={shown.editor} suggested={suggested} looking={looking} onFill={(spots) => void fill(spots)} onDone={stopSuggesting} />
            )}
            {shown && forOthers && !placing && !error && (
              <AskBar editor={shown.editor} who={who} onWho={setWho} onPeople={() => setPeopleOpen(true)} onDone={stopAsking} />
            )}
            {placing && !error && (
              <div className={BAR}>
                <p className="text-pretty">
                  <span className="pointer-coarse:hidden">
                    {cover ? 'Click or drag' : 'Click'} where {goes(placing.content)}, or press Enter to put{' '}
                    {placing.content.type === 'initials' ? 'them' : 'it'} in the middle.
                  </span>
                  <span className="hidden pointer-coarse:inline">Tap where {goes(placing.content)}.</span>
                </p>
                {placing.content.type !== 'ask' && ('pictureId' in placing.content.props || (isWritten(placing.content) && placing.content.type !== 'text')) && (
                  <Button variant="ghost" onClick={() => chooseToPlace(placing.content.type as OwnType, true)}>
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
            <Button variant="ghost" aria-expanded={!!stripOpen} onClick={() => setStripOpen(!stripOpen)}>
              <GalleryHorizontalEnd className="size-5" strokeWidth={1.5} aria-hidden />
              Pages
            </Button>
            <p className="px-2 text-sm whitespace-nowrap text-muted-foreground tabular-nums">
              <span className="sr-only sm:not-sr-only">Page </span>
              {page} of {shown.record.pages.length}
            </p>
            {stripOpen && <PageTools {...pageTools!} className="max-md:hidden" />}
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
          {stripOpen && (
            <div className="border-b">
              <PageTools {...pageTools!} className="justify-center pt-1 md:hidden" />
              <Thumbnails view={shown.view} editor={shown.editor} pages={shown.record.pages} current={page} />
            </div>
          )}
        </footer>
      )}
      {dialog}
      <input
        ref={imageInput}
        type="file"
        accept="image/png,image/jpeg"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = '' // so the same file can be chosen again
          if (file) void chooseImage(file)
        }}
      />
      <SignatureDialog
        open={pickerOpen}
        picking={picking}
        onName={(name) => keepProfile({ name })}
        onCancel={() => setPickerOpen(false)}
        onSkip={() => {
          skip()
          setPickerOpen(false)
        }}
        onUse={(signature) => {
          setPickerOpen(false)
          take(signatureToPlace(signature, profile?.idLine))
        }}
        onClosed={onDialogClosed}
      />
      {shown && (
        <FinishDialog
          open={finishOpen}
          editor={shown.editor}
          pages={shown.record.pages}
          suggested={suggested?.spots ?? []}
          title={shown.record.title}
          locked={shown.locked}
          pdf={shown.pdf}
          profile={profile}
          onProfile={keepProfile}
          finish={(choices, signal) => finishDocument(shown.record, shown.pdf, shown.editor.revision, choices, signal)}
          onClose={() => setFinishOpen(false)}
          onClosed={() => finishButton.current?.focus()}
        />
      )}
      {shown && (
        <PeopleDialog
          open={peopleOpen}
          editor={shown.editor}
          profile={profile}
          onDone={() => {
            setPeopleOpen(false)
            askOthers()
          }}
          onClose={() => setPeopleOpen(false)}
          onClosed={() => (forOthers ? scroller : askButton).current?.focus({ preventScroll: true })}
        />
      )}
      {shown && (
        <SendDialog
          open={sendOpen}
          editor={shown.editor}
          title={shown.record.title}
          locked={shown.locked}
          pdf={shown.pdf}
          profile={profile}
          onProfile={keepProfile}
          make={(what, signal) => makeRequest(shown.record, shown.pdf, shown.editor.revision, what, signal)}
          onShow={showItems}
          onClose={() => setSendOpen(false)}
          onClosed={() => finishButton.current?.focus()}
        />
      )}
      <FieldDialog
        open={askOpen}
        asking={asking}
        onCancel={() => setAskOpen(false)}
        onSkip={() => {
          skip()
          setAskOpen(false)
        }}
        onAnswer={(type, text) => {
          keepProfile({ [type]: text })
          setAskOpen(false)
          take(textToPlace({ type, props: { text, ink } }))
        }}
        onClosed={onDialogClosed}
      />
    </div>
  )
}

/** Whether the changes are on the device, and undo and redo. */
function Changes({ editor, children }: { editor: Editor; children: ReactNode }) {
  const { mode, saved, problem, undo, redo } = useStore(editor.state)
  const [slow, setSlow] = useState(false)
  // Most saves are over before anyone could read "Saving…".
  useEffect(() => {
    if (saved && mode !== 'arranging') return
    const timer = setTimeout(() => setSlow(true), 300)
    return () => {
      clearTimeout(timer)
      setSlow(false)
    }
  }, [saved, mode])
  const arranging = mode === 'arranging'
  if (mode !== 'edit' && !arranging) return null
  const unsaved = !(saved && !arranging) && (problem && !arranging ? 'Not saved' : slow && 'Saving…')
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
      <Button variant="ghost" size="icon" aria-label="Undo" title="Undo" aria-disabled={arranging || !undo.length} onClick={editor.undo}>
        <Undo2 className="size-5" strokeWidth={1.5} />
      </Button>
      <Button variant="ghost" size="icon" aria-label="Redo" title="Redo" aria-disabled={arranging || !redo.length} onClick={editor.redo}>
        <Redo2 className="size-5" strokeWidth={1.5} />
      </Button>
      {children}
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

// `more` ones are in a second row on a phone, which More opens.
const TOOLS: { type: OwnType; icon: LucideIcon; more?: boolean }[] = [
  { type: 'signature', icon: Signature },
  { type: 'initials', icon: CaseUpper },
  { type: 'date', icon: CalendarDays },
  { type: 'name', icon: UserRound, more: true },
  { type: 'email', icon: Mail, more: true },
  { type: 'company', icon: Building2, more: true },
  { type: 'title', icon: BriefcaseBusiness, more: true },
  { type: 'text', icon: Type },
  { type: 'check', icon: Check },
  { type: 'cross', icon: X, more: true },
  { type: 'whiteout', icon: Eraser, more: true },
  { type: 'highlight', icon: Highlighter, more: true },
  { type: 'image', icon: Image, more: true },
  { type: 'drawing', icon: Pencil, more: true },
]
// Where the whole name is too wide for a phone.
const SHORT: Partial<Record<OwnType, string>> = { check: 'Check', drawing: 'Draw' }
const FIRST_MORE = TOOLS.findIndex(({ more }) => more)

interface ToolsProps {
  editor: Editor
  /** The properties are open, which on a phone take their place: there is no room for both and the page. */
  covered: boolean
  /** They place fields for others. */
  forOthers: boolean
  suggesting: boolean
  onSuggest: () => void
  /** A click, or a key (`keyboard`), on a tool. */
  onChoose: (type: OwnType, button: HTMLElement, keyboard: boolean) => void
  dragging: {
    onPointerDown: (event: PointerEvent<HTMLElement>, type: OwnType) => void
    onPointerMove: (event: PointerEvent<HTMLElement>) => void
    onPointerUp: (event: PointerEvent<HTMLElement>) => void
    onPointerCancel: () => void
  }
}

/** What can be put on a page: down the left side, or along the bottom on a phone. */
function Tools({ editor, covered, forOthers, suggesting, onSuggest, onChoose, dragging: { onPointerDown, ...dragging } }: ToolsProps) {
  const mode = useStore(editor.state, (state) => state.mode)
  const [more, setMore] = useState(false)
  const moreButton = useRef<HTMLButtonElement>(null)
  const look = 'h-14 flex-col gap-1 px-1 text-xs max-sm:w-1/6 max-sm:px-0'
  const inMore = cn('max-sm:order-2', !more && 'max-sm:hidden')
  const button = ({ type, icon: Icon, more: hides }: (typeof TOOLS)[number]) => (
    <Button
      key={type}
      variant="ghost"
      disabled={mode !== 'edit'}
      title={`${NAMES[type]} (${LETTER[type]})`}
      aria-keyshortcuts={LETTER[type]}
      onClick={(event) => {
        // The page needs the room now, and focus something to go back to.
        const from = more && hides ? moreButton.current! : event.currentTarget
        setMore(false)
        onChoose(type, from, event.detail === 0)
      }}
      onPointerDown={(event) => onPointerDown(event, type)}
      {...dragging}
      className={cn(look, hides && !forOthers && inMore)}
    >
      <Icon className="size-5" strokeWidth={1.5} aria-hidden />
      {(forOthers && FIELDS[type] && FIELD_NAMES[FIELDS[type].field]) || (SHORT[type] ?? NAMES[type])}
    </Button>
  )
  const own = !forOthers
  return (
    // The second row opens above the first, so More stays under the finger. It is before what it opens, to a screen reader too.
    <div
      role="region"
      aria-label={own ? 'Tools' : 'Fields for others'}
      className={cn(
        'flex shrink-0 border-t p-1 max-sm:touch-none max-sm:flex-wrap-reverse sm:w-22 sm:touch-pan-y sm:flex-col sm:overflow-y-auto sm:border-t-0 sm:border-r sm:p-2 sm:[scrollbar-width:thin]',
        covered && 'max-sm:hidden',
      )}
    >
      {(own ? TOOLS.slice(0, FIRST_MORE) : TOOLS.filter(({ type }) => FIELDS[type])).map(button)}
      {own && (
        <>
          <Button ref={moreButton} variant="ghost" aria-expanded={more} onClick={() => setMore(!more)} className={cn(look, 'order-1 sm:hidden')}>
            <Ellipsis className="size-5" strokeWidth={1.5} aria-hidden />
            More
          </Button>
          {TOOLS.slice(FIRST_MORE).map(button)}
          <Button
            variant="ghost"
            disabled={mode !== 'edit'}
            title="Suggested spots"
            aria-pressed={suggesting}
            onClick={() => {
              setMore(false)
              onSuggest()
            }}
            className={cn(look, inMore, 'aria-pressed:bg-primary/10 aria-pressed:text-primary')}
          >
            <Sparkles className="size-5" strokeWidth={1.5} aria-hidden />
            <span>
              Suggest<span className="sr-only"> spots</span>
            </span>
          </Button>
        </>
      )}
    </div>
  )
}

interface FollowingProps {
  what: Placing
  /** Only over the document, as for a tool that was clicked. */
  onlyOver: boolean
  hover: Hover
  shownPages: StoreApi<{ pages: ShownPage[] }>
  column: HTMLElement
  signer: string
}

// shortcut: never revoked, which keeps each signature chosen (a few kB) for as long as the page is open; revoke them on leaving the viewer if that grows.
const pictures = new WeakMap<Blob, string>()
const pictureOf = (png: Blob) => pictures.get(png) ?? pictures.set(png, URL.createObjectURL(png)).get(png)!

/** What is about to be placed, under the pointer. */
function Following({ what: { content, png, width, height, who }, onlyOver, hover, shownPages, column, signer }: FollowingProps) {
  const { at, over } = useStore(hover)
  const pages = useStore(shownPages, (state) => state.pages)
  const picture = png && pictureOf(png)
  if (!at || (onlyOver && !over)) return null
  return <Ghost size={{ width, height }} faint={!over} {...{ content, picture, signer, who, pages, column, at }} />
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
