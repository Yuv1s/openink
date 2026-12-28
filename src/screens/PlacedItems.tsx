import {
  useId,
  type ComponentProps,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal, flushSync } from 'react-dom'
import {
  AlignCenterVertical,
  AlignEndVertical,
  AlignStartHorizontal,
  AlignStartVertical,
  BringToFront,
  CopyPlus,
  Lock,
  LockOpen,
  Maximize2,
  Minimize2,
  PenLine,
  SendToBack,
  SlidersHorizontal,
  Trash2,
  type LucideIcon,
} from 'lucide-react'
import { useStore, type StoreApi } from 'zustand'
import { MOD } from '@/commands'
import { Button } from '@/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import type { Editor } from '@/lib/edit/editor'
import { resize, scaled, toColumn, toShown, upright, type Corner, type Rect, type ShownPage } from '@/lib/edit/geometry'
import { snapBy } from '@/lib/edit/guides'
import { askSays, isBox, isWritten, nameOf, passNext, type Asking, type Item } from '@/lib/edit/items'
import { layOut } from '@/lib/edit/parts'
import { roomBelow, sizeIn, textOf } from '@/lib/edit/text'
import { align, dropBy, nudge, onSheets, sheetsOf, type Places, type Sheet, type Side } from '@/lib/edit/together'
import type { PdfView } from '@/lib/render'
import type { Box, Point } from '@/lib/render/layout'
import type { PageRecord } from '@/lib/store'
import { cn } from '@/lib/utils'
import { Face } from '@/screens/ItemFace'
import { useFocusBack } from '@/screens/useFocusBack'
import { WriteText, type Writing } from '@/screens/WriteText'

const ARROWS: Record<string, [x: number, y: number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
}
const CORNERS: Corner[] = [[-1, -1], [1, -1], [-1, 1], [1, 1]]

interface PlacedItemsProps {
  view: PdfView
  editor: Editor
  /** The pages near enough to the view to be drawn, which the view keeps up to date. */
  shownPages: StoreApi<{ pages: ShownPage[] }>
  pages: PageRecord[]
  /** What is dragged lines up with what is there. */
  snaps: boolean
  /** Who the ID lines name. */
  signer: string
  /** Something is about to be placed, so a press goes through to the page, even onto another item. */
  placing: boolean
  writing?: Writing
  /** Text is to be written. What it is for is at a point of the window. */
  onWrite: (what: Writing, at: { x: number; y: number }) => void
  onWritten: () => void
  /** The chosen items' properties, where they aren't always there. */
  propertiesOpen: boolean
  onProperties: () => void
  /** Gives a chosen item the focus, or the document when none is drawn. */
  focusItem: () => void
  onDuplicate: () => void
  scroller: RefObject<HTMLElement | null>
  /** What is on the pages under them. */
  children?: ReactNode
}

/** A press on an item, until the click that ends it. */
interface Press {
  id: string
  wasChosen: boolean
  mouse: boolean
}

/** A drag so far, in CSS pixels: of what is chosen, or of one corner of item `id`. */
interface Drag {
  id: string
  by: Point
  corner?: Corner
  free: boolean
  /** Alt was down as it began: the originals stay, and copies move. */
  copy: boolean
  /** Where what it moves lands if it is let go now, which is where it is shown. None for a corner. */
  places?: Places
  /** The lines it snaps to, in the column. */
  lines?: Box[]
}

const limitsOf = (item: Item) => ({ below: roomBelow(item), thin: item.type === 'drawing' || item.type === 'image' })

/** Its rectangle on the page as shown, with a corner dragged as far as `drag` says. */
function resized(item: Item, page: ShownPage, { by, corner, free }: Drag): Rect {
  const rect = toShown(item, page)
  if (!corner) return rect
  const scale = page.box.width / page.width
  const by_ = { x: by.left / scale, y: by.top / scale }
  return resize(page, rect, corner, by_, { free: isBox(item) ? !free : free && textOf(item) === undefined, ...limitsOf(item) })
}

const meets = (a: Box, b: Box) =>
  a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height

/** What has been placed on the pages that are drawn, over them. */
export function PlacedItems(props: PlacedItemsProps) {
  const { view, editor, shownPages, pages, signer, snaps, placing, writing, propertiesOpen, scroller } = props
  const { onWrite, onWritten, onProperties, focusItem, onDuplicate } = props
  const { mode, items, pictures, people, selected } = useStore(editor.state)
  const shown = useStore(shownPages, (state) => state.pages)
  const keys = useId()
  const column = view.overlay
  const press = useRef<Press>(undefined)
  const grab = useRef<Omit<Drag, 'by' | 'free'> & { from: Point; moved: boolean; loose?: boolean }>(undefined)
  const [drag, setDrag] = useState<Drag>()
  const shownDrag = useRef<Drag>(undefined) // as it was last drawn
  const band = useRef<{ from: Point; before: string[]; moved: boolean }>(undefined)
  const [marquee, setMarquee] = useState<Box>()
  const ignoreClick = useRef(false) // the one that ends a drag, or the press that opened the menu
  const noted = useRef<string>(undefined) // the item a menu opens for
  const [menuOpen, setMenuOpen] = useState(false)
  // Radix doesn't say the menu closed when it goes with the edit mode.
  if (menuOpen && mode !== 'edit') setMenuOpen(false)
  const live = !placing && !menuOpen

  const chosen = items.filter(({ id }) => selected.includes(id))
  const sheets = () => sheetsOf(view.laidOut(), pages)
  // Fields for others come last, over all else, as they are in the PDF that is sent.
  const layered = [...items.filter(({ type }) => type !== 'ask'), ...items.filter(({ type }) => type === 'ask')]
  const drawn = shown.flatMap((page) => layered.filter(({ pageId }) => pageId === pages[page.index].pageId).map((item) => ({ item, page })))

  // In the column, not the window, so scrolling while dragging doesn't throw it off.
  const pointAt = (event: PointerEvent): Point => {
    const { top, left } = column.getBoundingClientRect()
    return { top: event.clientY - top, left: event.clientX - left }
  }

  const dragged = (event: PointerEvent): Drag | undefined => {
    const now = grab.current
    if (!now) return undefined
    // Only while it has the pointer, not one drawn again after it scrolled away.
    if (!(event.currentTarget as Element).hasPointerCapture(event.pointerId)) return void (grab.current = undefined)
    const { top, left } = pointAt(event)
    const by = { top: top - now.from.top, left: left - now.from.left }
    now.moved ||= Math.hypot(by.top, by.left) > 3 // less is a hand that shakes in a click
    if (!now.moved) return undefined
    const drag = { id: now.id, by, corner: now.corner, free: event.shiftKey, copy: now.copy }
    // Alt held turns snapping off (D55). As it was at the last move, so letting go lands where it was shown.
    if (event.type === 'pointermove') now.loose = event.altKey
    if (event.altKey) altUsed.current = true
    if (now.corner) return drag
    const all = sheets()
    const moving = onSheets(chosen.filter((item) => moves(item, drag)), all)
    if (now.loose || !snaps) return { ...drag, places: dropBy(moving, by, all) }
    // A copy doesn't snap to its originals either, or it could land exactly on top of them and print twice (D54).
    const still = items.filter((item) => !moving.some((one) => one.item === item))
    const snapped = snapBy(now.id, moving, by, all, still, (page) => view.textLines(page.index))
    return { ...drag, ...snapped, places: dropBy(moving, snapped.by, all) }
  }
  const letGo = () => {
    grab.current = undefined
    shownDrag.current = undefined
    setDrag(undefined)
  }
  // Alt let go after it was used in a drag, during it or after the drop, would open the browser menu on Windows.
  const altUsed = useRef(false)
  /** What a drag moves: what is chosen, less the locked unless it copies, or the one whose corner it is. */
  const moves = (item: Item, { id, corner, copy }: Drag) =>
    corner ? item.id === id : selected.includes(item.id) && (copy || !item.locked)

  const take = (event: PointerEvent<HTMLElement>, item: Item, corner?: Corner) => {
    press.current = undefined
    ignoreClick.current = false
    const isChosen = selected.includes(item.id)
    // With a finger an item is chosen first, so a swipe that starts on one still scrolls.
    if (event.button !== 0 || !event.isPrimary || (event.pointerType === 'touch' && !isChosen)) return
    press.current = { id: item.id, wasChosen: isChosen, mouse: event.pointerType === 'mouse' }
    if (!isChosen) editor.select(event.shiftKey ? [...selected, item.id] : [item.id])
    // Dragged by a locked one, nothing moves; Alt still copies it.
    if (item.locked && !event.altKey && !corner) return
    event.currentTarget.setPointerCapture(event.pointerId)
    grab.current = { id: item.id, from: pointAt(event), moved: false, corner, copy: event.altKey && !corner }
    if (event.altKey) altUsed.current = true
  }
  const drop = (event: PointerEvent<HTMLElement>) => {
    // Where it was last shown, as a snap can change with a pixel, or with a page's text read since.
    const end = dragged(event) && (shownDrag.current ?? dragged(event))
    letGo()
    if (!end) return
    ignoreClick.current = true
    if (!end.places) {
      const item = items.find(({ id }) => id === end.id)
      const page = item && sheets().find(({ pageId }) => pageId === item.pageId)
      return void (page && editor.change({ [item.id]: upright(resized(item, page, end), page) }))
    }
    const { copy, places } = end
    flushSync(() => (copy ? editor.duplicate(places) : editor.change(places)))
    // A new page moves it among the items, which drops the focus.
    if (!document.activeElement?.matches('[data-selected]')) focusItem()
  }
  useEffect(() => {
    const stay = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Alt' || !altUsed.current) return
      altUsed.current = false
      event.preventDefault()
    }
    addEventListener('keyup', stay)
    return () => removeEventListener('keyup', stay)
  }, [])
  // An item scrolled out of the view takes the pointer with it, and no pointerup comes.
  if (drag && !drawn.some(({ item }) => item.id === drag.id)) setDrag(undefined)
  const dragging = {
    onPointerMove: (event: PointerEvent) => setDrag((shownDrag.current = dragged(event))),
    onPointerUp: drop,
    onPointerCancel: letGo,
  }

  const click = (event: MouseEvent<HTMLButtonElement>, item: Item) => {
    const was = event.detail === 0 ? undefined : press.current // a key ignores the press
    press.current = undefined
    if (event.detail !== 0 && ignoreClick.current) return void (ignoreClick.current = false)
    if (!event.shiftKey) {
      editor.select([item.id])
      return event.currentTarget.focus({ preventScroll: true }) // Safari doesn't
    }
    // Shift takes it out, or adds it; a press has already added what wasn't chosen.
    if (was ? !was.wasChosen : !selected.includes(item.id)) return void (was || editor.select([...selected, item.id]))
    flushSync(() => editor.select(selected.filter((id) => id !== item.id)))
    if (was?.mouse) focusItem() // or the keys would still act on it
  }

  /** Opens an item's text where it is. */
  const write = (item: Item) => {
    const page = sheets().find(({ pageId }) => pageId === item.pageId)
    if (!page || item.locked || !isWritten(item)) return
    const rect = toShown(item, page)
    const [box, { top, left }] = [toColumn(rect, page), column.getBoundingClientRect()]
    const { id, pageId } = item
    onWrite({ id, pageId, content: item, x: rect.x, y: rect.y, size: sizeIn(rect.h, item.props.text) }, { x: left + box.left, y: top + box.top })
  }

  const onKeyDown = (event: KeyboardEvent, item: Item, wrapper: HTMLElement) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    // What is chosen, even with the focus on one Shift+Enter just took out.
    const those = selected.length ? chosen : [item]
    const arrow = ARROWS[event.key]
    if (arrow) {
      event.preventDefault()
      wrapper.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      const step = event.shiftKey ? 10 : 1
      const unlocked = those.filter(({ locked }) => !locked)
      const places = nudge(onSheets(unlocked, sheets()), arrow[0] * step, arrow[1] * step)
      if (places) editor.change(places, event.repeat)
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      editor.remove(those.map(({ id }) => id))
    } else if (event.key === 'Enter' && !event.shiftKey && (event.target as Element).matches('[data-selected]') && chosen.length === 1 && isWritten(item)) {
      event.preventDefault() // it is a click, and a new line in the text
      write(item)
    } else if (event.key === 'Escape') {
      if (grab.current) return letGo()
      editor.select([])
      scroller.current?.focus({ preventScroll: true })
    }
  }

  // Drawn with the mouse from an empty part of the column, it chooses what it touches as it goes.
  const backdrop = {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      ignoreClick.current = false
      if (event.button !== 0 || event.pointerType !== 'mouse') return
      event.currentTarget.setPointerCapture(event.pointerId)
      band.current = { from: pointAt(event), before: event.shiftKey ? selected : [], moved: false }
    },
    onPointerMove: (event: PointerEvent) => {
      const now = band.current
      if (!now) return
      const { top, left } = pointAt(event)
      now.moved ||= Math.hypot(top - now.from.top, left - now.from.left) > 3
      if (!now.moved) return
      const box = {
        left: Math.min(left, now.from.left),
        top: Math.min(top, now.from.top),
        width: Math.abs(left - now.from.left),
        height: Math.abs(top - now.from.top),
      }
      setMarquee(box)
      const unlocked = items.filter(({ locked }) => !locked)
      const hits = onSheets(unlocked, sheets()).filter(({ rect, page }) => meets(toColumn(rect, page), box))
      const next = [...new Set([...now.before, ...hits.map(({ item }) => item.id)])]
      if (next.join() !== selected.join()) editor.select(next)
    },
    onPointerUp: () => {
      ignoreClick.current = band.current?.moved ?? false
      band.current = undefined
      setMarquee(undefined)
      if (ignoreClick.current) focusItem() // so the keys act on what it chose
    },
    onPointerCancel: () => {
      band.current = undefined
      setMarquee(undefined)
    },
    // Events in here don't reach the document's own handlers, which are outside this portal in React.
    onClick: () => {
      if (ignoreClick.current) return void (ignoreClick.current = false)
      if (writing) (document.activeElement as HTMLElement | null)?.blur() // iOS doesn't
      editor.select([])
    },
  }

  const alignTo = (side: Side) => editor.change(align(onSheets(chosen.filter(({ locked }) => !locked), sheets()), side))
  const allLocked = chosen.length > 0 && chosen.every(({ locked }) => locked)
  const lock = () => editor.change(Object.fromEntries(chosen.map(({ id }) => [id, { locked: !allLocked }])))
  const remove = () => editor.remove(selected)
  const deletable = chosen.filter(({ locked }) => !locked) // what Delete takes away

  const owner = drawn.findLast(({ item }) => selected.includes(item.id)) // the bar goes with it
  const bar = owner && live && !drag && !writing && (
    <Bar label={chosen.length === 1 ? nameOf(chosen[0]) : `${chosen.length} items`} {...{ column, scroller }}>
      {allLocked ? (
        <Button variant="ghost" onClick={lock}>
          <LockOpen className="size-5" strokeWidth={1.5} aria-hidden />
          Unlock
        </Button>
      ) : (
        <>
          {chosen.length === 1 && isWritten(owner.item) && <Tool label="Edit text" icon={PenLine} onClick={() => write(owner.item)} />}
          {chosen.length === 1 ? (
            <OneSize {...owner} editor={editor} />
          ) : (
            <Aligning onAlign={chosen.filter(({ locked }) => !locked).length > 1 ? alignTo : undefined} />
          )}
          <Tool label="Duplicate" icon={CopyPlus} onClick={onDuplicate} />
          <Tool label="Properties" icon={SlidersHorizontal} aria-expanded={propertiesOpen} onClick={onProperties} className="lg:hidden" />
          <Tool
            label={deletable.length === 1 ? `Delete ${deletable[0].type === 'ask' ? 'field' : deletable[0].type}` : `Delete ${deletable.length} items`}
            title="Delete"
            icon={Trash2}
            onClick={remove}
          />
        </>
      )}
    </Bar>
  )

  const under = drag?.places && sheets() // the page a drag is over may not be one that is drawn
  const one = chosen.length === 1 && !chosen[0].locked ? chosen[0] : undefined
  const writingOn = writing && sheets().find(({ pageId }) => pageId === writing.pageId)
  const forward = one && passNext(items, one.id, 1)
  const back = one && passNext(items, one.id, -1)

  return createPortal(
    <>
      <p id={keys} hidden>
        Arrow keys move it, further with Shift. Delete removes it. Enter changes text. Shift+Enter adds it to what is chosen, or takes it
        out.
      </p>
      <p role="status" className="sr-only">
        {mode === 'edit' && selected.length > 1 && `${selected.length} chosen`}
      </p>
      {mode === 'edit' && <div className={cn('absolute inset-0 select-none', live && 'pointer-events-auto')} {...backdrop} />}
      {props.children}
      {mode !== 'edit' ? (
        drawn.map(({ item, page }) => {
          const parts = layOut(item, toShown(item, page), page, signer)
          const picture = 'pictureId' in item.props ? pictures.get(item.props.pictureId) : undefined
          return (
            <div key={item.id} role="img" aria-label={labelOf(item, page, signer, people)} className="absolute select-none" style={parts.frame}>
              <Face content={item} parts={parts} picture={picture} who={whoFor(item, people)} />
            </div>
          )
        })
      ) : (
        <ContextMenu
          onOpenChange={(open) => {
            if (open) {
              const id = noted.current
              if (id && !selected.includes(id)) editor.select([id])
              letGo()
              ignoreClick.current = true
            }
            setMenuOpen(open)
          }}
        >
          <ContextMenuTrigger asChild>
            <div className="contents">
              {drawn.map(({ item, page }) => (
                <PlacedItem
                  key={item.id}
                  {...{ item, page, signer, keys, scroller, live }}
                  label={labelOf(item, page, signer, people)}
                  who={whoFor(item, people)}
                  picture={'pictureId' in item.props ? pictures.get(item.props.pictureId) : undefined}
                  chosen={selected.includes(item.id)}
                  written={writing?.id === item.id}
                  handles={one?.id === item.id}
                  drag={drag && moves(item, drag) ? drag : undefined}
                  over={under?.find(({ pageId }) => pageId === drag?.places?.[item.id]?.pageId)}
                  bar={owner?.item === item && bar}
                  on={{
                    take,
                    dragging,
                    click,
                    write,
                    keyDown: onKeyDown,
                    note: (id) => (noted.current = id),
                    focus: (id) => selected.includes(id) || editor.select([id]),
                  }}
                />
              ))}
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              focusItem()
            }}
          >
            <ContextMenuItem onSelect={onDuplicate}>
              <CopyPlus />
              Duplicate
              <ContextMenuShortcut>{MOD}D</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuItem disabled={!forward} onSelect={() => one && editor.order(one.id, 1)}>
              <BringToFront />
              Bring forward
            </ContextMenuItem>
            <ContextMenuItem disabled={!back} onSelect={() => one && editor.order(one.id, -1)}>
              <SendToBack />
              Send back
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={lock}>
              {allLocked ? <LockOpen /> : <Lock />}
              {allLocked ? 'Unlock' : 'Lock'}
            </ContextMenuItem>
            <ContextMenuItem disabled={allLocked} onSelect={remove}>
              <Trash2 />
              Delete
              <ContextMenuShortcut>Del</ContextMenuShortcut>
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )}
      {mode === 'edit' && writing && writingOn && (
        <WriteText
          key={writing.id}
          page={writingOn}
          item={items.find(({ id }) => id === writing.id)}
          onEnd={onWritten}
          {...{ writing, editor, focusItem }}
        />
      )}
      {drag?.lines?.map((line, index) => <div key={index} aria-hidden data-guide className="absolute z-20 bg-pink-500" style={line} />)}
      {marquee && <div className="absolute rounded-xs border border-paper-accent bg-paper-accent/10" style={marquee} />}
    </>,
    column,
  )
}

const whoFor = (item: Item, people: readonly Asking[]) => {
  const person = item.type === 'ask' ? people.find(({ id }) => id === item.props.personId) : undefined
  return person && (person.name || person.role)
}

function labelOf(item: Item, page: ShownPage, signer: string, people: readonly Asking[]) {
  const text = textOf(item)
  // It begins with what can be read in it, for whoever says that to press it.
  const name = item.type === 'ask' ? `${askSays(item.props, whoFor(item, people))} field` : nameOf(item)
  const says = text !== undefined ? `: ${text}` : item.type === 'signature' && signer ? `, signed by ${signer}` : ''
  return `${name}, page ${page.index + 1}${says}${item.locked ? ', locked' : ''}`
}

interface PlacedItemProps extends Pick<PlacedItemsProps, 'signer' | 'scroller'> {
  item: Item
  page: ShownPage
  label: string
  picture?: string
  /** Who fills it in, if somebody else does. */
  who?: string
  chosen: boolean
  /** It is open to be written in, which shows it. */
  written: boolean
  /** It is the only one chosen, and isn't locked. */
  handles: boolean
  /** The drag that moves it or one of its corners. */
  drag?: Drag
  /** The page it would land on. */
  over?: Sheet
  /** Not while something is placed, or the menu is open. */
  live: boolean
  keys: string
  bar: ReactNode
  on: {
    take: (event: PointerEvent<HTMLElement>, item: Item, corner?: Corner) => void
    dragging: Pick<HandleProps, 'onPointerMove' | 'onPointerUp' | 'onPointerCancel'>
    click: (event: MouseEvent<HTMLButtonElement>, item: Item) => void
    write: (item: Item) => void
    keyDown: (event: KeyboardEvent, item: Item, wrapper: HTMLElement) => void
    /** What a menu that opens now is for. */
    note: (id: string) => void
    focus: (id: string) => void
  }
}

function PlacedItem({ item, page, label, picture, who, signer, chosen, written, handles, drag, over, live, keys, scroller, bar, on }: PlacedItemProps) {
  const wrapper = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useFocusBack(wrapper, scroller) // it may be deleted, or its page scrolled far away
  const place = drag?.places?.[item.id]
  const parts =
    place && over
      ? layOut(item, toShown(place, over), over, signer)
      : layOut(item, drag ? resized(item, page, drag) : toShown(item, page), page, signer)
  const left = drag?.copy ? layOut(item, toShown(item, page), page, signer) : undefined // what a copy leaves behind
  const { frame, own } = parts
  const moving = drag && !drag.corner
  // Round what a corner resizes, so only down to the line under it. Text is short, so its handles stand clear of it.
  const beside = textOf(item) !== undefined ? 8 : 4
  const ring = { left: own.left - beside, top: own.top - 4, width: own.width + beside * 2, height: own.height + (parts.line ? 4 : 8) }
  const note = () => on.note(item.id)

  return (
    <>
      {left && (
        <div aria-hidden className="absolute select-none" style={left.frame}>
          <Face content={item} parts={left} picture={picture} who={who} />
        </div>
      )}
      <div
        ref={wrapper}
        data-chosen={chosen || undefined}
        // Raised or scaled it is a layer of its own, so a highlight blends as a whole then.
        className={cn('absolute', drag && 'z-10', drag && item.type === 'highlight' && 'mix-blend-multiply', written && 'invisible')}
        style={frame}
        onKeyDown={(event) => on.keyDown(event, item, wrapper.current!)}
        onPointerDownCapture={note}
        onContextMenuCapture={note}
      >
        <button
          ref={button}
          type="button"
          aria-label={label}
          aria-describedby={keys}
          aria-pressed={chosen}
          data-selected={chosen || undefined}
          data-dragging={moving || undefined}
          // Tabbing to another item chooses it alone; to one of those chosen keeps them.
          onFocus={(event) => event.currentTarget.matches(':focus-visible') && on.focus(item.id)}
          onClick={(event) => on.click(event, item)}
          onDoubleClick={() => on.write(item)}
          onPointerDown={(event) => on.take(event, item)}
          {...on.dragging}
          className={cn(
            'group absolute -inset-1 rounded-sm outline-none select-none',
            item.locked ? 'cursor-default' : 'cursor-grab',
            chosen && !item.locked && 'touch-none', // a swipe on a locked one scrolls
            'transition-[scale,box-shadow] duration-150 ease-out',
            'data-dragging:scale-[1.03] data-dragging:cursor-grabbing data-dragging:shadow-[0_12px_32px_-12px_rgb(0_0_0/0.35)]',
            'scroll-m-20', // room for what is beside it
            // However small it is shown, there is room for a finger.
            'before:absolute before:top-1/2 before:left-1/2 before:size-full before:-translate-1/2 pointer-coarse:before:min-h-11 pointer-coarse:before:min-w-11',
            live && 'pointer-events-auto',
          )}
        >
          <span className="absolute inset-1">
            <span
              className={cn(
                'absolute rounded-sm transition-[box-shadow,background-color] duration-150 ease-out',
                chosen
                  ? 'bg-paper-accent/8 ring-2 ring-paper-accent group-focus-visible:ring-3'
                  : 'group-hover:ring-1 group-hover:ring-paper-accent/50 group-focus-visible:ring-3 group-focus-visible:ring-paper-accent/60',
              )}
              style={ring}
            />
            <Face content={item} parts={parts} picture={picture} who={who} />
            {chosen && item.locked && (
              <span
                aria-hidden
                className="absolute grid size-5 -translate-1/2 place-items-center rounded-full bg-paper-accent text-white"
                style={{ left: ring.left + ring.width, top: ring.top }}
              >
                <Lock className="size-3" strokeWidth={2} />
              </span>
            )}
          </span>
        </button>
        {handles &&
          !moving &&
          live &&
          CORNERS.map((corner) => (
            <Handle
              key={corner.join()}
              {...{ corner, ring }}
              onPointerDown={(event) => {
                on.take(event, item, corner)
                button.current!.focus({ preventScroll: true }) // so Escape lets go of it
              }}
              {...on.dragging}
            />
          ))}
        {bar}
      </div>
    </>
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
        'pointer-events-auto absolute z-10 size-2.5 -translate-1/2 touch-none rounded-full bg-white ring-2 ring-paper-accent',
        // There is more of it to take hold of, outwards, so it doesn't cover what it belongs to.
        'before:absolute before:size-5 pointer-coarse:before:size-11',
        right > 0 ? 'before:left-0' : 'before:right-0',
        down > 0 ? 'before:top-0' : 'before:bottom-0',
        right === down ? 'cursor-nwse-resize' : 'cursor-nesw-resize',
      )}
    />
  )
}

/** An icon button of the bar. */
function Tool({ label, title = label, icon: Icon, ...props }: { label: string; icon: LucideIcon } & ComponentProps<typeof Button>) {
  return (
    <Button variant="ghost" size="icon" aria-label={label} title={title} {...props}>
      <Icon className="size-5" strokeWidth={1.5} />
    </Button>
  )
}

/** Smaller and Larger, for one item. Each says when it can do no more. */
function OneSize({ item, page, editor }: { item: Item; page: ShownPage; editor: Editor }) {
  const sizeBy = (by: number) => {
    const rect = toShown(item, page)
    const to = scaled(page, rect, by, limitsOf(item))
    return Math.abs(to.w - rect.w) < 0.01 ? undefined : () => editor.change({ [item.id]: upright(to, page) })
  }
  const [smaller, larger] = [sizeBy(1 / 1.1), sizeBy(1.1)]
  return (
    <>
      <Tool label="Smaller" icon={Minimize2} aria-disabled={!smaller} onClick={smaller} />
      <Tool label="Larger" icon={Maximize2} aria-disabled={!larger} onClick={larger} />
    </>
  )
}

const SIDES = [
  ['left', 'Align left', AlignStartVertical],
  ['centre', 'Align centres', AlignCenterVertical],
  ['right', 'Align right', AlignEndVertical],
  ['top', 'Align tops', AlignStartHorizontal],
] as const

/** For several. It needs two that can move. */
function Aligning({ onAlign }: { onAlign?: (side: Side) => void }) {
  return SIDES.map(([side, label, icon]) => (
    <Tool key={side} label={label} icon={icon} aria-disabled={!onAlign} onClick={onAlign && (() => onAlign(side))} />
  ))
}

interface BarProps extends Pick<PlacedItemsProps, 'scroller'> {
  label: string
  column: HTMLElement
  children: ReactNode
}

/** Below what is chosen, or above it where the view ends too soon. */
function Bar({ label, column, scroller, children }: BarProps) {
  const bar = useRef<HTMLDivElement>(null)
  // After every render, as each may have moved what it is for, and as the view scrolls past it.
  useLayoutEffect(() => {
    const view = scroller.current!
    const place = () => {
      const { offsetWidth: width, offsetHeight: height, parentElement, style } = bar.current!
      const item = parentElement!.getBoundingClientRect()
      const rects = [...column.querySelectorAll('[data-chosen]')].map((one) => one.getBoundingClientRect())
      const all = {
        top: Math.min(...rects.map(({ top }) => top)),
        bottom: Math.max(...rects.map(({ bottom }) => bottom)),
        left: Math.min(...rects.map(({ left }) => left)),
        right: Math.max(...rects.map(({ right }) => right)),
      }
      const { top, left } = view.getBoundingClientRect()
      const [right, bottom] = [left + view.clientWidth, top + view.clientHeight]
      const gap = Math.max(12, 22 - (all.bottom - all.top) / 2) // clear of the 44px a finger has for a small one
      const [under, over] = [all.bottom + gap, all.top - gap - height]
      // On it, when it is taller than the view.
      const y = under + height <= bottom ? under : over >= top ? over : bottom - height - 8
      const x = Math.max(Math.min((all.left + all.right - width) / 2, right - width - 8), left + 8)
      style.top = `${y - item.top}px`
      style.left = `${x - item.left}px`
    }
    place()
    view.addEventListener('scroll', place, { passive: true })
    return () => view.removeEventListener('scroll', place)
  })
  return (
    <div
      ref={bar}
      role="group"
      aria-label={label}
      className="pointer-events-auto absolute z-10 flex rounded-lg bg-popover p-1 text-popover-foreground shadow-[0_8px_24px_-8px_rgb(0_0_0/0.25)] ring-1 ring-foreground/10"
    >
      {children}
    </div>
  )
}
