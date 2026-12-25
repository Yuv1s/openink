import { createPortal } from 'react-dom'
import { useStore, type StoreApi } from 'zustand'
import { Button } from '@/components/ui/button'
import type { Editor } from '@/lib/edit/editor'
import { toColumn, type ShownPage } from '@/lib/edit/geometry'
import { namePages, NAMES } from '@/lib/edit/items'
import { openSpots, type PageSpot } from '@/lib/edit/spots'

/** What a look through the document found. */
export interface Suggested {
  spots: PageSpot[]
  /** The pages (from 1) that couldn't be read. */
  unread: number[]
}

interface SpotsProps {
  editor: Editor
  shownPages: StoreApi<{ pages: ShownPage[] }>
  /** What lies over the pages. */
  overlay: HTMLElement
  spots: PageSpot[]
  onFill: (spots: PageSpot[]) => void
}

/** The suggested spots with nothing in them yet, on the pages that are drawn: a press fills one in. */
export function Spots({ editor, shownPages, overlay, spots, onFill }: SpotsProps) {
  const { items, mode } = useStore(editor.state)
  const pages = useStore(shownPages, (state) => state.pages)
  if (mode !== 'edit') return null
  return createPortal(
    <div className="absolute inset-0 isolate">
      {openSpots(spots, items).map((spot) => {
        const page = pages.find(({ index }) => index === spot.page - 1)
        const box = page && toColumn(spot.rect, page)
        return (
          box && (
            <button
              key={spot.id}
              type="button"
              data-spot={spot.id}
              aria-label={`Fill in: ${NAMES[spot.type]}, page ${spot.page}`}
              onClick={() => onFill([spot])}
              style={{ ...box, fontSize: Math.min(12, box.height * 0.8) }}
              // On a touch screen a finger's width around it counts too, but never over the next one.
              className="pointer-events-auto absolute flex cursor-pointer items-center justify-center rounded-xs bg-paper-accent/10 leading-none font-medium whitespace-nowrap text-paper-accent outline-1 outline-paper-accent outline-dashed before:absolute before:top-1/2 before:-z-10 before:h-9 before:w-full before:-translate-y-1/2 hover:bg-paper-accent/20 focus-visible:outline-2 focus-visible:outline-solid pointer-fine:before:hidden"
            >
              {NAMES[spot.type]}
            </button>
          )
        )
      })}
    </div>,
    overlay,
  )
}

interface SpotsBarProps extends Pick<SpotsProps, 'editor' | 'onFill'> {
  /** None yet while the first look goes on. */
  suggested?: Suggested
  looking: boolean
  onDone: () => void
}

/** How many suggested spots are left, and a way to fill them all in. */
export function SpotsBar({ editor, suggested: { spots, unread } = { spots: [], unread: [] }, looking, onFill, onDone }: SpotsBarProps) {
  const { items, mode } = useStore(editor.state)
  const open = openSpots(spots, items)
  const says = () => {
    if (looking) return 'Looking for places to fill in…'
    if (open.length) {
      return `${open.length === 1 ? '1 place' : `${open.length} places`} to fill in, on ${namePages(open.map(({ page }) => page))}. Choose yours${open.length > 1 ? ', or fill them all' : ''}.`
    }
    if (spots.length) return 'Every suggested place is filled in.'
    return unread.length ? '' : 'No places to fill in were found. You can still put anything anywhere.'
  }
  return (
    <div className="pointer-events-auto flex animate-in items-center gap-2 rounded-lg bg-popover py-1.5 pr-1.5 pl-4 text-sm text-popover-foreground shadow-[0_16px_48px_-16px_rgb(0_0_0/0.25)] ring-1 ring-foreground/8 duration-200 ease-out fade-in-0 slide-in-from-top-2">
      <p className="text-pretty">
        {says()}
        {!looking && unread.length > 0 && ` OpenInk couldn't look through ${namePages(unread)}.`}
      </p>
      {!looking && open.length > 1 && mode === 'edit' && <Button onClick={() => onFill(open)}>Fill all</Button>}
      <Button variant="ghost" onClick={onDone}>
        {looking ? 'Cancel' : 'Done'}
      </Button>
    </div>
  )
}
