import { useId, useRef, useState, type ChangeEvent, type CompositionEvent, type RefObject } from 'react'
import { CopyPlus, Lock, LockOpen, Trash2, X } from 'lucide-react'
import { useStore } from 'zustand'
import { InkRow } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { Change, Editor } from '@/lib/edit/editor'
import { keepOn, LEAST, toShown, upright, type Paper } from '@/lib/edit/geometry'
import { COVERS, HIGHLIGHTS, inkOf, isCover, NAMES, type Item } from '@/lib/edit/items'
import { boxFor, breakLines, DATE_FORMATS, fontOf, formatDay, roomAcross, roomBelow, showBroken, sizeIn, textOf, type DateFormat, type FontName } from '@/lib/edit/text'
import { onEveryPage } from '@/lib/edit/together'
import { INKS } from '@/lib/ink'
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
  const chosen = items.filter(({ id }) => selected.includes(id))
  // What changes the size of one item needs its page, which may be scrolled far away.
  const page = chosen.length === 1 ? view.paperOf(pages.findIndex(({ pageId }) => pageId === chosen[0].pageId)) : undefined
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
      {mode === 'edit' && chosen.length > 0 && (
        <Details key={chosen.map(({ id }) => id).join()} {...{ chosen, page, view, pages, editor, scroller, onClose, onFormat }} />
      )}
      {mode === 'edit' && !chosen.length && (
        <p className="text-pretty text-muted-foreground">Choose something you placed to change how it looks.</p>
      )}
    </aside>
  )
}

interface DetailsProps extends Pick<PropertiesProps, 'view' | 'pages' | 'editor' | 'scroller' | 'onClose' | 'onFormat'> {
  chosen: Item[]
  page?: Paper
}

function Details({ chosen, page, view, pages, editor, scroller, onClose, onFormat }: DetailsProps) {
  const wrapper = useRef<HTMLDivElement>(null)
  const id = useId()
  useFocusBack(wrapper, scroller)
  const one = chosen.length === 1 && page ? chosen[0] : undefined
  const locked = chosen.every((item) => item.locked)
  const each = (change: Change) => Object.fromEntries(chosen.map((item) => [item.id, change]))
  const inks = new Set(chosen.map(inkOf))
  // Together they have only the colours that suit them all.
  const colors = chosen.every(({ type }) => type === 'highlight')
    ? HIGHLIGHTS
    : chosen.every((item) => inkOf(item) && !isCover(item))
      ? INKS
      : undefined

  // Its text, format, font and line under it change its size.
  const said = one && textOf(one)
  const size = one && page && said !== undefined ? sizeIn(toShown(one, page).h, said) : undefined
  const broken = (item: Item, text: string, size: number) =>
    page && item.type === 'text' ? breakLines(text, roomAcross(page.width, toShown(item, page).x, size), size, fontOf(item)) : text
  const change = (props: Change['props'], held?: boolean, wanted = size) => {
    if (!one || !page) return
    const next = { ...one, props: { ...one.props, ...props } } as Item
    const rect = toShown(one, page)
    if (next.type === 'text' && wanted && props?.text === undefined) {
      props = { ...props, text: (next.props.text = broken(next, next.props.text, wanted)) }
    }
    const text = textOf(next)
    const to = keepOn(page, text === undefined || !wanted ? rect : { ...rect, ...boxFor(text, wanted, fontOf(next)) }, roomBelow(next))
    editor.change({ [one.id]: { ...upright(to, page), props } }, held)
  }

  return (
    <div ref={wrapper} className="grid gap-5 max-sm:gap-3">
      <div className="flex min-h-9 items-center justify-between">
        <h2 className="font-medium text-balance">{chosen.length === 1 ? NAMES[chosen[0].type] : `${chosen.length} items`}</h2>
        <Button variant="ghost" size="icon" aria-label="Close" title="Close" onClick={onClose} className="-mr-2 lg:hidden">
          <X className="size-5" strokeWidth={1.5} />
        </Button>
      </div>
      <fieldset disabled={locked} className="grid min-w-0 gap-5 disabled:opacity-50 max-sm:gap-3">
        {one && 'text' in one.props && (
          <TextField
            many={one.type === 'text'}
            text={one.props.text}
            fit={(text) => (size ? broken(one, text, size) : text)}
            onText={(text, held) => change({ text }, held)}
          />
        )}
        {one?.type === 'date' && (
          <Choice
            label="Format"
            value={one.props.format}
            options={DATE_FORMATS.map((format) => [format, formatDay(one.props.day, format) + (ORDER[format] ?? '')])}
            onChoose={(format) => {
              change({ format })
              onFormat(format)
            }}
          />
        )}
        {size !== undefined && (
          <div className="grid grid-cols-[3fr_2fr] gap-3">
            {one?.type === 'text' && (
              <Choice<FontName>
                label="Font"
                value={one.props.font ?? 'plain'}
                options={[
                  ['plain', 'Plain'],
                  ['hand', 'Handwriting'],
                ]}
                onChoose={(font) => change({ font })}
              />
            )}
            <SizeField size={size} onSize={(wanted, held) => change({}, held, wanted)} />
          </div>
        )}
        {one && page && isCover(one) && (
          <div className="grid grid-cols-2 gap-3">
            {(['w', 'h'] as const).map((side) => (
              <SizeField
                key={side}
                label={side === 'w' ? 'Width' : 'Height'}
                size={toShown(one, page)[side]}
                min={LEAST}
                max={Math.floor(side === 'w' ? page.width : page.height)}
                onSize={(size, held) => editor.change({ [one.id]: upright(keepOn(page, { ...toShown(one, page), [side]: size }), page) }, held)}
              />
            ))}
          </div>
        )}
        {colors && (
          <div className="flex items-center justify-between">
            <p aria-hidden className="font-medium">
              {colors === INKS ? 'Ink' : 'Color'}
            </p>
            <InkRow colors={colors} ink={(inks.size === 1 && inkOf(chosen[0])) || ''} onInk={(ink) => editor.change(each({ props: { ink } }))} />
          </div>
        )}
        {chosen.some(({ type }) => type === 'whiteout') && <p className="text-pretty text-muted-foreground">{COVERS}</p>}
        {one?.type === 'signature' && (
          <div className="grid gap-1">
            <label className="flex items-center gap-2.5 pointer-coarse:min-h-11">
              <input
                type="checkbox"
                checked={one.props.idLine ?? false}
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
      </fieldset>
      {one?.type === 'initials' && pages.length > 1 && <EveryPage {...{ one, view, pages, editor }} />}
      <div className="grid grid-cols-2 gap-2">
        <Button variant="outline" onClick={() => editor.change(each({ locked: !locked }))}>
          {locked ? <LockOpen className="size-5" strokeWidth={1.5} aria-hidden /> : <Lock className="size-5" strokeWidth={1.5} aria-hidden />}
          {locked ? 'Unlock' : 'Lock'}
        </Button>
        <Button variant="outline" disabled={locked} onClick={() => editor.remove(chosen.map((item) => item.id))}>
          <Trash2 className="size-5" strokeWidth={1.5} aria-hidden />
          Delete
        </Button>
      </div>
    </div>
  )
}

/** One of a few, in the device's own list. */
function Choice<Value extends string>({ label, value, options, onChoose }: { label: string; value: Value; options: [Value, string][]; onChoose: (value: Value) => void }) {
  const id = useId()
  return (
    <div className="grid min-w-0 gap-2">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChoose(event.target.value as Value)}
        className="h-10 w-full min-w-0 rounded-md border border-input bg-background px-2 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:h-11 md:text-sm"
      >
        {options.map(([value, says]) => (
          <option key={value} value={value}>
            {says}
          </option>
        ))}
      </select>
    </div>
  )
}

interface SizeFieldProps {
  label?: string
  size: number
  min?: number
  max?: number
  onSize: (size: number, held: boolean) => void
}

/** A size in points, of text if nothing else is said. It changes as one that will do is typed, as one step to undo. */
function SizeField({ label = 'Size', size, min = 6, max = 144, onSize }: SizeFieldProps) {
  const id = useId()
  const typing = useRef(false)
  const [draft, setDraft] = useState<string>()
  return (
    <div className="grid min-w-0 gap-2">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      <Input
        id={id}
        type="number"
        inputMode="decimal"
        step={1}
        {...{ min, max }}
        value={draft ?? String(Math.round(size * 10) / 10)}
        onBlur={() => {
          typing.current = false
          setDraft(undefined)
        }}
        onChange={(event) => {
          setDraft(event.target.value)
          const wanted = event.target.valueAsNumber
          if (!(wanted >= min && wanted <= max)) return
          onSize(wanted, typing.current)
          typing.current = true
        }}
        className="tabular-nums"
      />
    </div>
  )
}

/** Initials, copied to the same corner of every other page, and what that did. */
function EveryPage({ one, view, pages, editor }: Pick<DetailsProps, 'view' | 'pages' | 'editor'> & { one: Item }) {
  const [said, setSaid] = useState('')
  const copy = () => {
    const papers = pages.flatMap(({ pageId }, index) => {
      const paper = view.paperOf(index)
      return paper ? [{ ...paper, pageId }] : []
    })
    // A long document just opened: its pages' sizes are still being read.
    if (papers.length < pages.length) return setSaid('Still reading the pages. Try again in a moment.')
    const places = onEveryPage(one, papers, editor.state.getState().items)
    editor.copyTo(one.id, places)
    setSaid(places.length ? `Added to ${places.length} ${places.length === 1 ? 'page' : 'pages'}.` : 'Every page already has these initials there.')
  }
  return (
    <div className="grid gap-1">
      <Button variant="outline" onClick={copy}>
        <CopyPlus className="size-5" strokeWidth={1.5} aria-hidden />
        Add to every page
      </Button>
      <p role="status" className="text-pretty text-muted-foreground tabular-nums empty:hidden">
        {said}
      </p>
    </div>
  )
}

/** What a name, email, company, title or text (`many` lines) says. Typed without a break, it is one step to undo. */
interface TextFieldProps {
  many: boolean
  text: string
  /** Breaks the lines that are too wide. */
  fit: (text: string) => string
  onText: (text: string, held: boolean) => void
}

function TextField({ many, text, fit, onText }: TextFieldProps) {
  const id = useId()
  const typing = useRef(false)
  // Emptied, or while an input method composes, the page keeps what it had. An undo ends that.
  const [draft, setDraft] = useState<{ typed: string; over: string }>()
  const Field = many ? 'textarea' : Input
  const write = (field: HTMLInputElement | HTMLTextAreaElement, composing = false) => {
    const plain = field.value.replaceAll('\t', ' ') // as WriteText does
    const typed = composing ? plain : fit(plain)
    showBroken(field, typed)
    if (composing || !typed.trim()) return setDraft({ typed, over: text })
    setDraft(undefined)
    if (typed === text) return
    onText(typed, typing.current)
    typing.current = true
  }
  return (
    <div className="grid gap-2">
      <label htmlFor={id} className="font-medium">
        Text
      </label>
      <Field
        id={id}
        rows={many ? 3 : undefined}
        value={draft?.over === text ? draft.typed : text}
        maxLength={many ? 2000 : 80}
        autoComplete="off"
        aria-describedby={many ? undefined : `${id}-only`}
        className={many ? 'block w-full min-w-0 resize-y rounded-md border border-input bg-background px-3 py-2 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 md:text-sm' : undefined}
        onBlur={() => {
          typing.current = false
          setDraft(undefined)
        }}
        onChange={(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => write(event.target, (event.nativeEvent as InputEvent).isComposing)}
        onCompositionEnd={(event: CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => write(event.currentTarget)}
      />
      {!many && (
        <p id={`${id}-only`} className="text-pretty text-muted-foreground">
          This changes it here only.
        </p>
      )}
    </div>
  )
}
