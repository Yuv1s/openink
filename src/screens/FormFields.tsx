import { memo, useLayoutEffect, useMemo, useRef, type ChangeEvent, type CSSProperties, type FocusEvent, type KeyboardEvent, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { ChevronDown } from 'lucide-react'
import { useStore, type StoreApi } from 'zustand'
import type { Editor } from '@/lib/edit/editor'
import { filledIn, isMark, layField, type Field, type Look } from '@/lib/edit/form'
import { toColumn, toShown, turn, type ShownPage } from '@/lib/edit/geometry'
import { FONTS, LINE_HEIGHT, widthOf } from '@/lib/edit/text'
import type { PdfView } from '@/lib/render'
import { cn } from '@/lib/utils'
import { useFocusBack } from '@/screens/useFocusBack'

interface FormFieldsProps {
  view: PdfView
  editor: Editor
  fields: readonly Field[]
  /** The pages near enough to the view to be drawn, which the view keeps up to date. */
  shownPages: StoreApi<{ pages: ShownPage[] }>
  /** Something is about to be placed, so a press goes through to the page. */
  placing: boolean
  /** Text of this size, in points, is about to be typed at a point of the window. */
  onWriting: (size: number, at: { x: number; y: number }) => void
  scroller: RefObject<HTMLElement | null>
}

const EVEN = 'ui-monospace, monospace' // for typing in cells: each letter is as wide as the next

/** Of one place. A file can have the same one on several pages. */
const keyOf = ({ page, id }: Field) => `${page} ${id}`

/** The PDF's own form: what can be filled in on the pages that are drawn, in the order Tab goes through it. */
export function FormFields({ view, editor, fields, shownPages, placing, onWriting, scroller }: FormFieldsProps) {
  const { mode, values } = useStore(editor.state)
  const pages = useStore(shownPages, (state) => state.pages)
  const layer = useRef<HTMLDivElement>(null)
  const groups = useMemo(() => new Map(fields.map(({ name }, n) => [name, `field ${n}`])), [fields])
  useLayoutEffect(() => {
    const places = filledIn(fields, values).map(({ field, value }) => {
      const ticked = isMark(field) && !field.drawn ? value === field.on : undefined
      return [keyOf(field), { id: field.id, page: field.page, ticked }] as const
    })
    view.fillIn(new Map(places))
  }, [view, fields, values])

  // The browser only finds the next field on a page that is drawn, and it may be on one far away.
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab' || event.ctrlKey || event.altKey || event.metaKey) return
    const at = fields.findIndex((field) => keyOf(field) === (event.target as HTMLElement).dataset.field)
    const others = event.shiftKey ? fields.slice(0, at).reverse() : fields.slice(at + 1)
    const next = others.find(({ kind, name }) => kind !== 'radio' || name !== fields[at].name) // a group is one stop
    if (!next || pages.some(({ index }) => index === next.page)) return
    event.preventDefault()
    flushSync(() => view.scrollToPage(next.page + 1))
    layer.current?.querySelector<HTMLElement>(`[data-field="${keyOf(next)}"]`)?.focus()
  }

  return (
    <div ref={layer} role="group" aria-label="Form" className="absolute inset-0 isolate scheme-light forced-color-adjust-none" onKeyDown={onKeyDown}>
      {pages.flatMap((page) =>
        fields
          .filter((field) => field.page === page.index)
          .map((field) => (
            <FormField
              key={keyOf(field)}
              filled={values.get(field.name)}
              group={groups.get(field.name)!}
              editable={mode === 'edit'}
              live={mode === 'edit' && !placing}
              {...{ field, page, editor, onWriting, scroller }}
            />
          )),
      )}
    </div>
  )
}

interface FormFieldProps extends Pick<FormFieldsProps, 'editor' | 'onWriting' | 'scroller'> {
  field: Field
  page: ShownPage
  /** Undefined while it is as the file has it. */
  filled?: string
  /** The same for each button of a group. */
  group: string
  editable: boolean
  live: boolean
}

/** One place of a field. The page shows what the file has there, until something else is filled in. */
const FormField = memo(function FormField({ field, page, filled, group, editable, live, editor, onWriting, scroller }: FormFieldProps) {
  const holder = useRef<HTMLLabelElement>(null)
  const typing = useRef(false)
  useFocusBack(holder, scroller) // its page may be scrolled far away
  const { name, kind, options, cells } = field
  const value = filled ?? field.value
  const look = useMemo(() => layField(field, value), [field, value])

  const box = toColumn(toShown(field, page), page)
  const turned = turn(field.rotation + page.rotation)
  const [width, height] = turned % 180 ? [box.height, box.width] : [box.width, box.height]
  const scale = width / look.w

  const fill = (value: string, held = false) => {
    editor.fill(name, value === field.value ? undefined : value, held)
    typing.current = true
  }
  const common = {
    'data-field': keyOf(field),
    'aria-label': field.label,
    disabled: !editable,
    onFocus: ({ currentTarget }: FocusEvent<HTMLElement>) => {
      typing.current = false
      editor.select([])
      const { left, top, height } = currentTarget.getBoundingClientRect()
      if (kind === 'text') onWriting(look.size, { x: left, y: top + height / 2 })
    },
  }
  const className = cn(
    'absolute inset-0 size-full appearance-none text-transparent outline-none',
    editable && 'bg-paper-accent/10 hover:bg-paper-accent/20',
  )

  let input
  if (kind === 'text') {
    const Input = field.multiLine ? 'textarea' : 'input'
    const gap = cells ? Math.max(0, (look.w / cells - widthOf('0', look.size, EVEN)) * scale) : 0
    const style: CSSProperties & Record<`--${string}`, string> = {
      '--ink': field.ink,
      '--paper': field.background ?? (isPale(field.ink) ? '#525252' : '#ffffff'),
      '--size': `${look.size * scale}px`,
      fontFamily: cells ? EVEN : FONTS.plain,
      lineHeight: LINE_HEIGHT,
      textRendering: 'geometricPrecision',
      textAlign: cells ? 'left' : field.align,
      // A letter in each cell. It is wider than the field, or the room after the last one would scroll the others along.
      ...(cells
        ? { letterSpacing: gap, paddingLeft: gap / 2, width: width + gap / 2, clipPath: `inset(0 ${gap / 2}px 0 0)` }
        : { padding: `${field.multiLine ? look.pad.y * scale : 0}px ${look.pad.x * scale}px` }),
    }
    input = (
      <Input
        {...common}
        value={value}
        maxLength={field.most}
        autoComplete="off"
        onChange={(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => fill(event.target.value.replaceAll('\t', ' '), typing.current)}
        style={style}
        // In text smaller than 16 pixels, iOS zooms the whole app.
        className={cn(className, 'resize-none overflow-hidden text-(length:--size) focus:bg-(--paper) focus:text-(--ink) pointer-coarse:text-[max(16px,var(--size))]')}
      />
    )
  } else if (kind === 'choice') {
    input = (
      <>
        <select {...common} value={value} onChange={(event) => fill(event.target.value, typing.current)} className={cn(className, 'cursor-pointer text-base')}>
          {[{ value: '', label: '' }, ...(value && !options.some((option) => option.value === value) ? [{ value, label: value }] : []), ...options].map((option, n) => (
            <option key={n} value={option.value} className="bg-white text-black">
              {option.label}
            </option>
          ))}
        </select>
        {editable && <ChevronDown aria-hidden className="pointer-events-none absolute inset-y-0 right-0.5 my-auto size-3.5 max-h-full text-paper-accent" />}
      </>
    )
  } else {
    input = (
      <input
        {...common}
        type={kind === 'radio' ? 'radio' : 'checkbox'}
        name={kind === 'radio' ? group : undefined}
        checked={value === field.on}
        onChange={(event) => fill(event.target.checked ? field.on : '')}
        className={cn(className, 'cursor-pointer', kind === 'radio' && 'rounded-full')}
      />
    )
  }

  return (
    <label
      ref={holder}
      style={{ left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height, rotate: turned ? `${turned}deg` : undefined }}
      // On a touch screen a finger's width around it counts too, but never over the next one.
      className={cn(
        'group/field absolute outline-paper-accent before:absolute before:top-1/2 before:left-1/2 before:-z-10 before:size-full before:min-h-9 before:min-w-9 before:-translate-1/2 has-focus-visible:outline-2 pointer-fine:before:hidden',
        kind === 'radio' && 'rounded-full',
        live && 'pointer-events-auto',
      )}
    >
      {/* Not under what is being typed, or its edges would show beside that. */}
      {filled !== undefined && !(isMark(field) && !field.drawn) && <FieldFace look={look} className={cn(kind === 'text' && 'group-focus-within/field:invisible')} />}
      {input}
    </label>
  )
})

/** What a field shows, drawn as the finished copy has it (paintLook). */
const FieldFace = ({ look: { w, h, shapes, lines, size, ink }, className }: { look: Look; className: string }) => (
  <svg aria-hidden viewBox={`0 0 ${w} ${h}`} className={cn('absolute inset-0 size-full', className)}>
    {shapes.map(({ path, fill, ink, width }, n) => (
      <path key={n} d={path} fill={fill ?? 'none'} stroke={ink} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" />
    ))}
    {lines.map(({ text, x, y }, n) => (
      <text key={n} x={x} y={y} fontFamily={FONTS.plain} fontSize={size} fill={ink} xmlSpace="preserve" textRendering="geometricPrecision">
        {text}
      </text>
    ))}
  </svg>
)

const isPale = (ink: string) => parseInt(ink.slice(3, 5), 16) > 160 // by its green, which is most of how light it is
