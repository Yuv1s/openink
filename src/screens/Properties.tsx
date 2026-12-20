import { useId, useRef, useState, type RefObject } from 'react'
import { Trash2, X } from 'lucide-react'
import { useStore } from 'zustand'
import { InkRow } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { Change, Editor } from '@/lib/edit/editor'
import { keepOn, toShown, upright, type Paper } from '@/lib/edit/geometry'
import { NAMES, type Item } from '@/lib/edit/items'
import { aspectOf, DATE_FORMATS, formatDay, roomBelow, textOf, type DateFormat } from '@/lib/edit/text'
import type { PdfView } from '@/lib/render'
import type { PageRecord } from '@/lib/store'
import { cn } from '@/lib/utils'
import { useFocusBack } from '@/screens/useFocusBack'

// 9/7 and 7/9 look alike.
const ORDER: Partial<Record<DateFormat, string>> = { 'MM/dd/yyyy': ' (month first)', 'dd/MM/yyyy': ' (day first)' }

interface PropertiesProps {
  ref: RefObject<HTMLElement | null>
  view: PdfView
  editor: Editor
  pages: PageRecord[]
  scroller: RefObject<HTMLElement | null>
  /** Only matters where there is no room for them to be there always. */
  open: boolean
  onClose: () => void
  /** A date format was chosen, which the next date starts with. */
  onFormat: (format: DateFormat) => void
}

/**
 * What can be changed about the chosen item: a column that is always there in a wide window, so choosing something
 * moves no page. In a narrower one it opens when asked for, and on a phone it is a sheet in place of the tools.
 */
export function Properties({ ref, view, editor, pages, scroller, open, onClose, onFormat }: PropertiesProps) {
  const { mode, items, selected } = useStore(editor.state)
  const item = items.find(({ id }) => id === selected)
  const page = item && view.paperOf(pages.findIndex(({ pageId }) => pageId === item.pageId)) // it may be scrolled far away
  return (
    <aside
      ref={ref}
      tabIndex={-1}
      aria-label="Properties"
      onKeyDown={(event) => event.key === 'Escape' && onClose()}
      className={cn(
        'w-64 shrink-0 overflow-y-auto border-l p-4 text-sm outline-none max-lg:animate-in max-lg:duration-200 max-lg:ease-out max-lg:fade-in-0',
        'max-sm:order-1 max-sm:max-h-[45dvh] max-sm:w-full max-sm:border-t max-sm:border-l-0',
        !open && 'max-lg:hidden',
      )}
    >
      {mode === 'edit' && page && <Details key={item.id} {...{ item, page, editor, scroller, onClose, onFormat }} />}
      {mode === 'edit' && !page && (
        <p className="text-pretty text-muted-foreground">Choose something you placed to change how it looks.</p>
      )}
    </aside>
  )
}

interface DetailsProps extends Pick<PropertiesProps, 'editor' | 'scroller' | 'onClose' | 'onFormat'> {
  item: Item
  page: Paper
}

function Details({ item, page, editor, scroller, onClose, onFormat }: DetailsProps) {
  const wrapper = useRef<HTMLDivElement>(null)
  const id = useId()
  useFocusBack(wrapper, scroller)

  const change = (props: Change['props'], held?: boolean) => {
    const next = { ...item, props: { ...item.props, ...props } } as Item
    const rect = toShown(item, page)
    const text = textOf(next)
    const to = keepOn(page, text === undefined ? rect : { ...rect, w: rect.h * aspectOf(text) }, roomBelow(next))
    editor.change(item.id, { ...upright(to, page), props }, held)
  }

  return (
    <div ref={wrapper} className="grid gap-5 max-sm:gap-3">
      <div className="flex min-h-9 items-center justify-between">
        <h2 className="font-medium">{NAMES[item.type]}</h2>
        <Button variant="ghost" size="icon" aria-label="Close" title="Close" onClick={onClose} className="-mr-2 lg:hidden">
          <X className="size-5" strokeWidth={1.5} />
        </Button>
      </div>
      {'text' in item.props && <TextField text={item.props.text} onText={(text, held) => change({ text }, held)} />}
      {item.type === 'date' && (
        <div className="grid gap-2">
          <label htmlFor={`${id}-format`} className="font-medium">
            Format
          </label>
          <select
            id={`${id}-format`}
            value={item.props.format}
            onChange={(event) => {
              const format = event.target.value as DateFormat
              change({ format })
              onFormat(format)
            }}
            className="h-10 w-full min-w-0 rounded-md border border-input bg-background px-2 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:h-11 md:text-sm"
          >
            {DATE_FORMATS.map((format) => (
              <option key={format} value={format}>
                {formatDay(item.props.day, format) + (ORDER[format] ?? '')}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="flex items-center justify-between">
        <p aria-hidden className="font-medium">
          Ink
        </p>
        <InkRow ink={item.props.ink} onInk={(ink) => change({ ink })} />
      </div>
      {item.type === 'signature' && (
        <div className="grid gap-1">
          <label className="flex items-center gap-2.5 pointer-coarse:min-h-11">
            <input
              type="checkbox"
              checked={item.props.idLine ?? false}
              onChange={(event) => change({ idLine: event.target.checked })}
              aria-describedby={`${id}-line`}
              className="size-4 accent-primary outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
            />
            Name, date and ID under it
          </label>
          <p id={`${id}-line`} className="text-pretty text-muted-foreground">
            The date and ID are filled in when you finish.
          </p>
        </div>
      )}
      <Button variant="outline" onClick={() => editor.remove(item.id)}>
        <Trash2 className="size-5" strokeWidth={1.5} aria-hidden />
        Delete
      </Button>
    </div>
  )
}

/** What a name, email, company or title says. Typed without a break, it is one step to undo. */
function TextField({ text, onText }: { text: string; onText: (text: string, held: boolean) => void }) {
  const id = useId()
  const typing = useRef(false)
  // Emptied, it stays as it was on the page until something is typed, or an undo changes it.
  const [blank, setBlank] = useState<{ typed: string; over: string }>()
  return (
    <div className="grid gap-2">
      <label htmlFor={id} className="font-medium">
        Text
      </label>
      <Input
        id={id}
        value={blank?.over === text ? blank.typed : text}
        maxLength={80}
        autoComplete="off"
        aria-describedby={`${id}-only`}
        onBlur={() => {
          typing.current = false
          setBlank(undefined)
        }}
        onChange={(event) => {
          const typed = event.target.value
          if (!typed.trim()) return setBlank({ typed, over: text })
          setBlank(undefined)
          onText(typed, typing.current)
          typing.current = true
        }}
      />
      <p id={`${id}-only`} className="text-pretty text-muted-foreground">
        This changes it here only.
      </p>
    </div>
  )
}
