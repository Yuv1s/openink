import { useEffect, useEffectEvent, useMemo, useRef, useState, type ComponentProps } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, Check } from 'lucide-react'
import { createStore, useStore, type StoreApi } from 'zustand'
import { DeclineDialog } from '@/components/DeclineDialog'
import { LinkSteps } from '@/components/LinkSteps'
import { Nib } from '@/components/Nib'
import { PickerFooter, SignatureDialog, type Picking } from '@/components/SignatureDialog'
import { NoRoom, SignDialog } from '@/components/SignDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { WriteDialog } from '@/components/WriteDialog'
import { rectOf, toColumn, toShown, turn, type Rect, type Rotation, type ShownPage } from '@/lib/edit/geometry'
import { askSays } from '@/lib/edit/items'
import { DATE_FORMATS, formatDay, loadTextFont, today } from '@/lib/edit/text'
import { initialsOf, INKS } from '@/lib/ink'
import { download } from '@/lib/download'
import { hasLinks } from '@/lib/link/courier'
import { readable } from '@/lib/outside'
import { PdfView, type OpenPdf } from '@/lib/render'
import { isSame, PERSON_INKS } from '@/lib/request/ask'
import type { RequestField } from '@/lib/request/layer'
import { cleaned } from '@/lib/request/manifest'
import { namedOtherwise } from '@/lib/request/message'
import { paintSignature, paintText, pixelsOf, type Paper } from '@/lib/request/paint'
import { getProfile, listSignatures, type NewSignature, type Profile } from '@/lib/store'
import { cn } from '@/lib/utils'
import { asPdf, explain, handedOver, openRequest, type Asked } from '@/opening'
import { Notice } from '@/screens/Notice'
import { keepThumbnail, REAL_SIZE, useNoDrops, usePageTitle, useZoom } from '@/screens/viewing'
import { ZoomButtons } from '@/screens/ZoomButtons'

type Filled = { on: true } | { text: string; picture: HTMLCanvasElement }

interface Shown {
  pdf: OpenPdf
  view: PdfView
  profile?: Profile
  /** Where each field is on its page as shown, how far it is turned there, and how many points its page's units are. */
  places: Map<string, { rect: Rect; turned: Rotation; userUnit: number }>
}

interface SignProps {
  request: Asked
  /** The file has more turns in it now. */
  onSigned: () => void
}

/** Where a person fills in what a request asks of them, and can change nothing else (BUILDPLAN §11). */
export function Sign({ request, onSigned }: SignProps) {
  const { id, bytes, manifest, turns, code, here, sentAt, isNewer, kept, isOther } = request
  const { people, fields, sender } = manifest
  const person = people.at(turns.length)
  const last = turns.length ? people[turns.length - 1] : undefined
  const signedHere = here && !!last
  const [isBack, setBack] = useState(request.isBack)
  // Whether it is for this device to send on: not when the sender, who made it here, signs first, and not once it went back.
  const goesOn = here && !isBack && !!(last || (person && !isSame(person, sender)))
  const otherwise = turns.flatMap(({ signer }, at) => namedOtherwise(people[at], signer) && `${readable(people[at].name)}'s ${namedOtherwise(people[at], signer)}` || [])
  const scroller = useRef<HTMLDivElement>(null)
  const next = useRef<HTMLButtonElement>(null)
  const chosen = useRef(new Map<'signature' | 'initials', NewSignature>()) // for the next field of its kind too
  const choice = useRef(0) // counts what was tapped, so a slow answer doesn't land on a later one
  const [shownPages] = useState(() => createStore<{ pages: ShownPage[] }>(() => ({ pages: [] })))
  const [shown, setShown] = useState<Shown>()
  const [error, setError] = useState<string>()
  const [incomplete, setIncomplete] = useState(false)
  const [page, setPage] = useState(1)
  const [at, setAt] = useState<string>() // the field in hand
  const [filled, setFilled] = useState<ReadonlyMap<string, Filled>>(new Map())
  const [step, setStep] = useState<'look' | 'fill' | 'signed'>('look')
  const [dialog, setDialog] = useState<'intro' | 'pick' | 'write' | 'finish' | 'decline' | 'send' | undefined>(person && !goesOn ? 'intro' : undefined)
  const [sent, setSent] = useState(!!sentAt)
  const [again, setAgain] = useState(false) // as it was when the dialog opened, so its words stay
  const [noticed, setNoticed] = useState<ReadonlySet<'newer' | 'who'>>(new Set())
  const [picking, setPicking] = useState<Picking>()
  const [writing, setWriting] = useState<RequestField>()
  const [hint, setHint] = useState('')
  const view = shown?.view
  const zoom = useZoom(view)
  useNoDrops()
  usePageTitle(readable(manifest.title))

  useEffect(() => {
    let live = true
    let end = () => {}
    const open = async () => {
      try {
        // The font too, as text is measured and painted with it.
        const [pdf, profile] = await Promise.all([openRequest(request), getProfile().catch(() => undefined), loadTextFont()])
        end = () => void pdf.close()
        if (!live) return end()
        const boxes = new Map(
          await Promise.all([...new Set(fields.map(({ page }) => page))].map(async (index) => [index, await pdf.doc.getPage(index + 1)] as const)),
        )
        if (!live) return
        const places = new Map(
          fields.map((field) => {
            const { view: box, userUnit, rotate } = boxes.get(field.page)!
            const [w, h] = [(box[2] - box[0]) * userUnit, (box[3] - box[1]) * userUnit]
            const rotation = turn(rotate)
            const [width, height] = rotation % 180 ? [h, w] : [w, h]
            return [field.id, { rect: toShown(rectOf(field.rect, { view: box, userUnit }), { width, height, rotation }), turned: turn(rotation - field.rotation), userUnit }]
          }),
        )
        const view = new PdfView(scroller.current!, pdf, {
          maxFit: REAL_SIZE,
          onPageChange: setPage,
          onPagesShown: (pages) => shownPages.setState({ pages }),
          onError: (error) => setError(explain(error)),
          onIncomplete: () => setIncomplete(true),
        })
        end = () => {
          view.destroy()
          void pdf.close()
        }
        setShown({ pdf, view, profile, places })
        keepThumbnail(view, id).catch(() => {})
      } catch (error) {
        end()
        if (live) setError(explain(error))
      }
    }
    void open()
    return () => {
      live = false
      end()
    }
  }, [request, id, fields, shownPages])

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || dialog || error) return
    const action = { '+': zoom.zoomIn, '=': zoom.zoomIn, '-': zoom.zoomOut, '0': zoom.fit }[event.key]
    if (!action) return
    event.preventDefault() // the browser would zoom the whole app
    action()
  })
  const onWheel = useEffectEvent((event: WheelEvent) => zoom.onWheel(event))
  const onResize = useEffectEvent(() => zoom.sync())
  useEffect(() => {
    if (!view) return
    const container = scroller.current!
    const events = new AbortController()
    const { signal } = events
    window.addEventListener('keydown', (event) => onKeyDown(event), { signal })
    container.addEventListener('wheel', (event) => onWheel(event), { signal, passive: false })
    const resize = new ResizeObserver(() => onResize())
    resize.observe(container)
    return () => {
      events.abort()
      resize.disconnect()
    }
  }, [view])

  // In the order they are read.
  const own = useMemo(() => {
    const y = ({ id }: RequestField) => shown?.places.get(id)?.rect.y ?? 0
    return fields.filter(({ personId }) => personId === person?.id).sort((a, b) => a.page - b.page || y(a) - y(b))
  }, [fields, person, shown])
  const left = own.filter(({ id, required }) => required && !filled.has(id))
  const from = own.findIndex(({ id }) => id === at)
  // The one in hand for as long as it is empty, then the first after it, then whatever was passed over.
  const upNext = left.find((one) => own.indexOf(one) >= from) ?? left.at(0)
  const paperOf = (field: RequestField): Paper => ({
    field,
    userUnit: shown!.places.get(field.id)!.userUnit,
    pictures: own.filter(({ type }) => type !== 'checkbox').length,
  })
  const ink = shown?.profile?.ink ?? INKS[0].color
  const written = (field: RequestField, text: string) => {
    const picture = paintText(paperOf(field), text, ink)
    return picture && { text, picture }
  }
  const dated = (field: RequestField) => written(field, formatDay(today(), shown?.profile?.dateFormat ?? DATE_FORMATS[0]))

  const put = (field: RequestField, what?: Filled) => {
    setHint('')
    setFilled((now) => {
      const all = new Map(now)
      if (what) all.set(field.id, what)
      else all.delete(field.id)
      return all
    })
  }
  const focusField = (id = at) => {
    const button = id && view?.overlay.querySelector<HTMLElement>(`[data-field="${CSS.escape(id)}"]`)
    if (!button) return void scroller.current?.focus({ preventScroll: true })
    button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    button.focus({ preventScroll: true })
  }

  const show = (field: RequestField) => {
    const { rect } = shown!.places.get(field.id)!
    view!.scrollToPage(field.page + 1, rect.y + rect.h / 2)
  }

  const begin = () => {
    if (!person || !shown) return
    const known = own.flatMap((field) => {
      const what = field.type === 'name' ? written(field, person.name) : field.type === 'date' ? dated(field) : undefined
      return what ? [[field.id, what] as const] : []
    })
    const all = new Map(known)
    setFilled(all)
    const first = own.find(({ id, required }) => required && !all.has(id))
    if (first) show(first)
    setStep('fill')
    setDialog(undefined)
  }

  const sign = async (field: RequestField, signature: NewSignature) => {
    const turn = ++choice.current
    try {
      const picture = await paintSignature(paperOf(field), signature)
      if (turn !== choice.current) return
      const { name } = person!
      put(field, { text: field.type === 'initials' ? initialsOf(name) || name : name, picture })
    } catch {
      if (chosen.current.get(signature.kind) === signature) chosen.current.delete(signature.kind) // or "Next field" would try it again
      if (turn === choice.current) setHint("That picture couldn't be used. Choose or draw another.")
    }
  }

  /** What a tap on a field does. */
  const answer = async (field: RequestField) => {
    const { id, type } = field
    const turn = ++choice.current
    setAt(id)
    if (type === 'name' || type === 'text') {
      setWriting(field)
      return setDialog('write')
    }
    if (filled.has(id)) {
      if (type === 'signature' || type === 'initials') chosen.current.delete(type) // so the next tap offers another
      return put(field)
    }
    if (type === 'checkbox') return put(field, { on: true })
    if (type === 'date') return put(field, dated(field))
    const same = chosen.current.get(type)
    if (same) return sign(field, same)
    const saved = await listSignatures(type).catch(() => undefined) // one can still be made
    if (turn !== choice.current) return
    setPicking({ id: crypto.randomUUID(), kind: type, saved, name: person!.name, ink, askName: false })
    setDialog('pick')
  }

  const goOn = () => {
    if (!upNext) return setDialog('finish')
    setAt(upNext.id)
    show(upNext)
    requestAnimationFrame(() => focusField(upNext.id)) // once its page is there
    if (upNext.type === 'checkbox') return setHint('Tick the box if you agree.') // that is for the person to do
    void answer(upNext)
  }

  const who = person && readable(person.name)
  const close = () => setDialog(undefined)
  const onClosed = () => {
    if (step === 'fill' && at && !filled.has(at)) focusField()
    else (next.current ?? scroller.current)?.focus({ preventScroll: true })
  }
  const canDecline = person && step !== 'signed' && !here

  return (
    <div className="flex h-dvh flex-col">
      <header className="flex h-14 shrink-0 items-center gap-1 border-b px-2 sm:px-3">
        <Button asChild variant="ghost">
          <a href="#/">
            <ArrowLeft className="size-5" strokeWidth={1.5} aria-hidden />
            <span className="max-sm:sr-only">Home</span>
          </a>
        </Button>
        <h1 className="min-w-0 truncate px-2 text-sm font-medium" title={readable(manifest.title)}>
          {readable(manifest.title)}
        </h1>
        {canDecline && !error && (
          <Button variant="ghost" className="ml-auto" onClick={() => setDialog('decline')}>
            Decline
          </Button>
        )}
      </header>

      <div role="status" className="shrink-0">
        {incomplete && !error && (
          <Notice action="OK" onAction={() => setIncomplete(false)}>
            OpenInk can't show everything in this PDF. Check it in another app before you sign.
          </Notice>
        )}
        {isNewer && !error && !noticed.has('newer') && (
          <Notice action="OK" onAction={() => setNoticed(new Set([...noticed, 'newer']))}>
            The PDF you opened is an older copy. This is the newer one, which was already here.
          </Notice>
        )}
        {last && step === 'look' && dialog !== 'intro' && !error && !noticed.has('who') && (!person || otherwise.length > 0) && (
          <Notice action="OK" onAction={() => setNoticed(new Set([...noticed, 'who']))}>
            <span className="[overflow-wrap:anywhere]">OpenInk can't confirm who signed. {otherwise.join(' ') || 'The names are what each person typed.'}</span>
          </Notice>
        )}
      </div>

      <main className="relative min-h-0 flex-1">
        <div
          ref={scroller}
          tabIndex={0}
          role="region"
          aria-label="Document"
          className="pdf-pages isolate size-full overflow-auto overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
        />
        {shown &&
          !error &&
          createPortal(
            <Fields
              {...{ shown, filled, own, shownPages }}
              fields={fields}
              names={new Map(people.map(({ id, name }, index) => [id, { name: readable(name), ink: PERSON_INKS[index % PERSON_INKS.length], done: index < turns.length }]))}
              live={step === 'fill'}
              upNext={upNext?.id}
              onAnswer={(field) => void answer(field)}
            />,
            shown.view.overlay,
          )}
        <p role="status" className="sr-only">
          {!shown && !error && 'Opening…'}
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
        <>
          {/* Under the document, not over it, so that it never covers a field. */}
          {step !== 'signed' && (
            <div className="flex min-h-14 shrink-0 flex-wrap items-center justify-end gap-2 border-t px-4 py-2 text-sm">
              <p role="status" className="mr-auto min-w-0 text-pretty [overflow-wrap:anywhere]">
                {step === 'fill'
                  ? hint || (left.length ? `${left.length} ${left.length === 1 ? 'field' : 'fields'} left` : 'Every field you need is filled in.')
                  : !person
                    ? `Everyone has signed.${isBack ? ' Sent back through the link.' : ''}`
                    : goesOn && sent
                      ? `Waiting for ${who}.`
                      : signedHere
                        ? `${readable(last!.name)} has signed.`
                        : `It's ${who}'s turn.`}
                {!kept && step === 'look' && (isOther ? ' OpenInk kept another copy of it instead, so save or send this one now.' : ' There was no room to keep it here, so save the PDF.')}
              </p>
              {step === 'fill' ? (
                <Button ref={next} onClick={goOn}>
                  {left.length ? 'Next field' : 'Finish'}
                </Button>
              ) : (
                <>
                  {person && !isOther && (
                    <Button ref={goesOn ? undefined : next} variant={goesOn ? 'outline' : 'default'} className="max-w-full" onClick={begin}>
                      <span className="truncate">Continue as {who}</span>
                    </Button>
                  )}
                  {(goesOn || !person) && (
                    <Button ref={next} onClick={() => (goesOn ? (setAgain(sent), setDialog('send')) : download(asPdf(bytes), `${manifest.title} - signed.pdf`))}>
                      {person ? (sent ? `Remind ${who}` : 'Send it on') : goesOn ? 'Send it back' : 'Save the PDF'}
                    </Button>
                  )}
                </>
              )}
            </div>
          )}
          <footer className="flex h-14 shrink-0 items-center gap-1 border-t px-2 sm:px-3">
            <p className="px-2 text-sm whitespace-nowrap text-muted-foreground tabular-nums">
              Page {page} of {shown.pdf.doc.numPages}
            </p>
            <ZoomButtons zoom={zoom} />
          </footer>
        </>
      )}

      {person && (
        <Dialog open={dialog === 'intro' && !!shown && !error} onOpenChange={close}>
          <DialogContent
            showCloseButton={false}
            className="max-h-dvh overflow-y-auto short:gap-2 short:p-3"
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              onClosed()
            }}
          >
            <p className="flex items-center gap-2 text-base font-semibold">
              <Nib className="size-6 text-primary" />
              OpenInk
            </p>
            <DialogHeader>
              <DialogTitle className="[overflow-wrap:anywhere]">
                This is {who}'s turn. Continue as {who}?
              </DialogTitle>
              <DialogDescription className="text-pretty [overflow-wrap:anywhere]">
                The file says it's from {readable(sender.name)}
                {sender.email && ` (${readable(sender.email)})`}. {own.length === 1 ? 'There is 1 field' : `There are ${own.length} fields`} for you.
                {turns.length > 0 && ` Signed so far: ${new Intl.ListFormat('en').format(people.slice(0, turns.length).map(({ name }) => readable(name)))}. ${otherwise.join(' ')}`}
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-1 rounded-lg bg-foreground/3 p-3 ring-1 ring-foreground/8">
              <p>
                Check code <strong className="font-medium whitespace-nowrap tabular-nums select-all">{code}</strong>
              </p>
              <p className="text-pretty text-muted-foreground">
                Anyone can write a name in a file. If you didn't expect this, call {readable(sender.name)} on a number you know and compare the code. It only covers the PDF as it was first sent, not signatures added later.
              </p>
            </div>
            <PickerFooter>
              <Button variant="outline" onClick={close}>
                Just look
              </Button>
              <Button onClick={begin}>Continue</Button>
            </PickerFooter>
          </DialogContent>
        </Dialog>
      )}
      <SignatureDialog
        open={dialog === 'pick'}
        picking={picking}
        onName={() => {}}
        onCancel={close}
        onSkip={close}
        onUse={(signature) => {
          const field = own.find(({ id }) => id === at)
          chosen.current.set(signature.kind, signature)
          close()
          if (field) void sign(field, signature)
        }}
        onClosed={() => next.current?.focus({ preventScroll: true })}
      />
      <WriteDialog
        open={dialog === 'write'}
        field={writing}
        value={writing && filled.get(writing.id)}
        onWrite={(typed) => {
          const field = writing!
          const text = cleaned(typed.replaceAll('\t', ' '), field.type === 'text').trim()
          const what = text ? written(field, text) : undefined
          if (text && !what) return false
          put(field, what)
          close()
          return true
        }}
        onClose={close}
        onClosed={onClosed}
      />
      {person && (
        <>
          <SignDialog
            open={dialog === 'finish'}
            request={request}
            filled={() =>
              own.flatMap(({ id }): ReturnType<ComponentProps<typeof SignDialog>['filled']> => {
                const what = filled.get(id)
                if (!what) return []
                return 'on' in what ? [{ id, on: true }] : [{ id, text: what.text, pixels: pixelsOf(what.picture) }]
              })
            }
            onClose={close}
            onSigned={() => {
              close()
              setStep('signed')
              onSigned()
            }}
            onClosed={onClosed}
          />
          <DeclineDialog open={dialog === 'decline'} manifest={manifest} person={person} onClose={close} onClosed={onClosed} />
        </>
      )}
      <Dialog open={dialog === 'send'} onOpenChange={close}>
        <DialogContent
          showCloseButton={false}
          className={cn('max-h-dvh overflow-y-auto short:gap-2 short:p-3', hasLinks && 'sm:max-w-md')}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            onClosed()
          }}
        >
          <LinkSteps
            pdf={asPdf(bytes)}
            loose={kept ? undefined : id}
            manifest={manifest}
            done={turns.length}
            code={code}
            again={again}
            onHanded={() => {
              setSent(true)
              handedOver(id).catch(() => {}) // only the note that it was sent is missing then
            }}
            onBack={() => setBack(true)}
            onTaken={() => {
              close()
              onSigned()
            }}
            onClose={close}
          >
            {!kept && <NoRoom />}
          </LinkSteps>
        </DialogContent>
      </Dialog>
    </div>
  )
}

interface FieldsProps {
  shown: Shown
  shownPages: StoreApi<{ pages: ShownPage[] }>
  fields: readonly RequestField[]
  /** The person's own, in the order they are read. */
  own: readonly RequestField[]
  names: ReadonlyMap<string, { name: string; ink: string; done: boolean }>
  filled: ReadonlyMap<string, Filled>
  /** The person's own can be filled in. */
  live: boolean
  /** The one to fill in next. */
  upNext?: string
  onAnswer: (field: RequestField) => void
}

/** The person's own fields, to fill in, and whose the others are that still wait. */
function Fields({ shown: { places }, shownPages, fields, own, names, filled, live, upNext, onAnswer }: FieldsProps) {
  const pages = useStore(shownPages, (state) => state.pages)
  const boxes = (list: readonly RequestField[]) =>
    list.flatMap((field) => {
      const page = pages.find(({ index }) => index === field.page)
      return page ? [{ field, box: toColumn(places.get(field.id)!.rect, page) }] : []
    })
  return (
    <div role="group" aria-label="Form" data-form className="absolute inset-0 isolate scheme-light forced-color-adjust-none">
      {boxes(fields.filter(({ personId }) => !names.get(personId)!.done && !(live && own[0]?.personId === personId))).map(({ field, box }) => {
        const { name, ink } = names.get(field.personId)!
        return (
          <span
            key={field.id}
            className="absolute flex items-center overflow-clip bg-white text-left outline-1 -outline-offset-1 outline-current"
            style={{ ...box, color: ink, fontSize: Math.min(12, box.height * 0.6) }}
          >
            <span className="truncate px-[0.4em] leading-none font-medium">{askSays({ field: field.type, required: field.required }, name)}</span>
          </span>
        )
      })}
      {live &&
        boxes(own).map(({ field, box }) => {
          const what = filled.get(field.id)
          const says = askSays({ field: field.type, required: field.required })
          const isNext = field.id === upNext
          return (
            <button
              key={field.id}
              type="button"
              data-field={field.id}
              role={field.type === 'checkbox' ? 'checkbox' : undefined}
              aria-checked={field.type === 'checkbox' ? !!what : undefined}
              aria-current={isNext ? 'step' : undefined}
              aria-label={`${says}, page ${field.page + 1}${what && 'text' in what ? `: ${readable(what.text)}` : ''}`}
              onClick={() => onAnswer(field)}
              style={{ ...box, fontSize: Math.min(12, box.height * 0.6) }}
              // On a touch screen a finger's width around it counts too, but never over the next one.
              className={cn(
                'pointer-events-auto absolute flex items-center outline-2 -outline-offset-1 outline-paper-accent transition-colors duration-150 ease-out before:absolute before:top-1/2 before:left-1/2 before:-z-10 before:size-full before:min-h-9 before:min-w-9 before:-translate-1/2 focus-visible:outline-3 focus-visible:outline-offset-1 pointer-fine:before:hidden',
                what ? 'bg-white outline-1' : isNext ? 'bg-step outline-4 focus-visible:outline-6' : field.required ? 'bg-paper-accent/15 hover:bg-paper-accent/25' : 'bg-paper-accent/5 outline-dashed hover:bg-paper-accent/15',
              )}
            >
              {what ? (
                'on' in what ? (
                  <Check className="size-full text-black" strokeWidth={3} aria-hidden />
                ) : (
                  <Picture canvas={what.picture} box={box} turned={places.get(field.id)!.turned} />
                )
              ) : (
                field.type !== 'checkbox' && <span className={cn('truncate px-[0.4em] leading-none font-medium', isNext ? 'text-black' : 'text-paper-accent')}>{says}</span>
              )}
            </button>
          )
        })}
    </div>
  )
}

/** The very picture that is signed, turned as its field is: a page can be turned after a field was put on it. */
function Picture({ canvas, box, turned }: { canvas: HTMLCanvasElement; box: { width: number; height: number }; turned: Rotation }) {
  const [width, height] = turned % 180 ? [box.height, box.width] : [box.width, box.height]
  return (
    <span
      aria-hidden
      ref={(place) => place?.replaceChildren(canvas)}
      className="absolute top-1/2 left-1/2 -translate-1/2 *:size-full"
      style={{ width, height, rotate: turned ? `${turned}deg` : undefined }}
    />
  )
}
