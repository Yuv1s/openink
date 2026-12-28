import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Mail } from 'lucide-react'
import { useStore } from 'zustand'
import { Field } from '@/components/Field'
import { leavesOut } from '@/components/leavesOut'
import { PickerFooter } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { download } from '@/lib/download'
import type { Editor } from '@/lib/edit/editor'
import { isSame, type AskProblem } from '@/lib/request/ask'
import type { Person } from '@/lib/request/layer'
import { MOST_NAME, MOST_PEOPLE } from '@/lib/request/manifest'
import { draftOf, isOneAddress, messageFor } from '@/lib/request/message'
import type { OpenPdf } from '@/lib/render'
import { StoreError, type Profile } from '@/lib/store'
import { explain, OpenError, type Request } from '@/opening'

/** Why it can't be sent yet, for what isn't wrong with a field here. */
function whyNotYet(problem: AskProblem) {
  switch (problem.why) {
    case 'no-name':
      return "Somebody on the list has no name yet. Close this and choose People to add it."
    case 'no-fields':
      return `${problem.person.name} has nothing to fill in yet. Close this and place a field for them, or take them off the list.`
    case 'too-many-fields':
      return `${problem.person.name} has more than 100 fields, the most one person can have.`
    case 'overlap':
      return 'Two fields are on top of each other. Close this to see them, then move one.'
    case 'astray':
      return "A field here isn't wholly on a page, or is for somebody who isn't on the list. Close this and delete it, or undo your last change."
    case 'no-title':
      return 'The document name has nothing in it that can be read. Type another.'
    case 'no-sender':
      return 'Your name has nothing in it that can be read. Type it again.'
    case 'too-many-people':
      return `A PDF can go to ${MOST_PEOPLE} people at most. Close this and choose People to take some off the list.`
    case 'nobody':
      return 'Nobody is on the list yet. Close this and choose People.'
  }
}

const list = (names: string[]) => new Intl.ListFormat('en').format(names)

interface SendProps {
  editor: Editor
  title: string
  /** It took a password to open. */
  locked: boolean
  pdf: Pick<OpenPdf, 'removes'>
  profile?: Profile
  onProfile: (change: Profile) => void
  make: (what: { title: string; sender: Omit<Person, 'id'> }, signal: AbortSignal) => Promise<Request | AskProblem>
  /** Shows these items, once this has closed. */
  onShow: (ids: string[]) => void
}

interface SendDialogProps extends SendProps {
  open: boolean
  onClose: () => void
  onClosed: () => void
}

/** Makes the PDF that the others sign, then helps the person send it: only they can, from their own mail or share sheet. */
export function SendDialog({ open, onClose, onClosed, ...rest }: SendDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent
        showCloseButton={false}
        className="max-h-dvh overflow-y-auto short:gap-2 short:p-3"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onClosed()
        }}
      >
        <Send {...rest} open={open} onClose={onClose} />
      </DialogContent>
    </Dialog>
  )
}

function Send({ open, editor, title: called, locked, pdf, profile, onProfile, make, onShow, onClose }: Omit<SendDialogProps, 'onClosed'>) {
  const { items, people, saved, problem } = useStore(editor.state)
  const [title, setTitle] = useState(called)
  const [sender, setSender] = useState({ name: profile?.name ?? '', email: profile?.email ?? '' })
  const [wrong, setWrong] = useState<{ title?: string; name?: string; email?: string }>({})
  const [failure, setFailure] = useState('')
  const [state, setState] = useState<'ready' | 'working' | Request>('ready')
  const working = useRef<AbortController>(undefined)
  const submit = useRef<HTMLButtonElement>(null)
  useEffect(() => () => working.current?.abort(), [open]) // closing it calls it off, before it has faded out

  if (typeof state === 'object') return <Ready request={state} onClose={onClose} />

  const start = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!open || state === 'working' || !saved) return
    const from = { name: sender.name.trim(), email: sender.email.trim() }
    const problems = {
      ...(!title.trim() && { title: 'Give it a name they will know.' }),
      ...(!from.name && { name: 'Enter your name.' }),
      ...(from.email && !isOneAddress(from.email) && { email: 'Enter an email like name@example.com.' }),
    }
    setWrong(problems)
    const [first] = Object.keys(problems)
    if (first) return (event.currentTarget.elements.namedItem(first) as HTMLElement).focus()
    onProfile({ name: from.name, ...(from.email && { email: from.email }) })
    const { signal } = (working.current = new AbortController())
    submit.current?.focus() // the fields go off, so none can keep the focus
    setState('working')
    setFailure('')
    try {
      const made = await make({ title, sender: from }, signal)
      if (signal.aborted) return
      if (!('why' in made)) return setState(made)
      if (made.why === 'overlap' || made.why === 'astray') onShow(made.ids)
      setFailure(whyNotYet(made))
    } catch (error) {
      if (signal.aborted) return
      setFailure(
        error instanceof OpenError || error instanceof StoreError
          ? explain(error)
          : "OpenInk couldn't make the PDF to send. Your document is still here and unchanged. Try again. If it keeps failing, this PDF has something in it that OpenInk can't send for others to sign.",
      )
    }
    setState('ready')
  }

  const mine = items.some(({ type }) => type === 'signature') && !people.some((person) => isSame(person, sender))
  return (
    <form noValidate onSubmit={start} className="grid min-w-0 grid-cols-1 gap-4 short:gap-2">
      <DialogHeader>
        <DialogTitle>Send for signing</DialogTitle>
        <DialogDescription className="text-pretty">OpenInk makes a PDF for them to sign. You send it yourself, so it only goes where you send it.</DialogDescription>
      </DialogHeader>
      <fieldset disabled={state === 'working'} className="grid min-w-0 grid-cols-1 gap-3 text-pretty">
        <ol aria-label="Who signs, in order" className="grid grid-cols-1 gap-1.5">
          {people.map(({ id, name, ink }, at) => {
            const count = items.filter((item) => item.type === 'ask' && item.props.personId === id).length
            return (
              <li key={id} className="flex items-center gap-2">
                <span
                  aria-hidden
                  className="grid size-6 shrink-0 place-content-center rounded-full text-xs font-medium text-white tabular-nums forced-color-adjust-none"
                  style={{ backgroundColor: ink }}
                >
                  {at + 1}
                </span>
                <span className="min-w-0 truncate font-medium">{name}</span>
                <span className={count ? 'ml-auto shrink-0 text-muted-foreground tabular-nums' : 'ml-auto shrink-0 text-destructive'}>
                  {count ? `${count} ${count === 1 ? 'field' : 'fields'}` : 'No fields yet'}
                </span>
              </li>
            )
          })}
        </ol>
        <Field
          label="Document name"
          name="title"
          aria-required
          maxLength={MOST_NAME}
          value={title}
          problem={wrong.title}
          onValue={(title) => {
            setTitle(title)
            setWrong({ ...wrong, title: undefined })
          }}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label="Your name"
            name="name"
            aria-required
            autoComplete="name"
            maxLength={MOST_NAME}
            value={sender.name}
            problem={wrong.name}
            onValue={(name) => {
              setSender({ ...sender, name })
              setWrong({ ...wrong, name: undefined })
            }}
          />
          <Field
            label="Your email (optional)"
            name="email"
            type="email"
            autoComplete="email"
            maxLength={MOST_NAME}
            value={sender.email}
            hint="Where the signed PDF comes back to."
            problem={wrong.email}
            onValue={(email) => {
              setSender({ ...sender, email })
              setWrong({ ...wrong, email: undefined })
            }}
          />
        </div>
        {mine && <p>Your own signature goes along as a picture on the page, without a digital seal. To sign with one, add yourself under People and place a field for yourself.</p>}
        {locked && <p>This document needs a password. The PDF you send won't have one.</p>}
        {pdf.removes.length > 0 && <p>{leavesOut(pdf.removes)}</p>}
        {items.some(({ type }) => type === 'whiteout') && <p>Whiteout only covers what's under it. Whoever gets this PDF can still find that text.</p>}
      </fieldset>
      <p role="status" className="text-pretty [overflow-wrap:anywhere] empty:absolute">
        {state === 'working' && <span className="sr-only">Making the PDF…</span>}
        {failure}
        {!saved && problem ? "Your last changes aren't saved yet. Close this and choose Try again to save them." : ''}
      </p>
      <PickerFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button ref={submit} type="submit" aria-disabled={state === 'working' || !saved}>
          {state === 'working' ? 'Making the PDF…' : 'Make the PDF'}
        </Button>
      </PickerFooter>
    </form>
  )
}

/** It is made: how to get it to whoever signs first. */
function Ready({ request: { pdf, removed, code, manifest }, onClose }: { request: Request; onClose: () => void }) {
  const { title, sender, people } = manifest
  const [first, ...rest] = people
  const mine = isSame(first, sender) // by name alone where an email is missing, so sending stays possible
  const heading = useRef<HTMLHeadingElement>(null)
  const [said, setSaid] = useState('')
  useEffect(() => heading.current?.focus(), [])

  const file = new File([pdf], `${title} - to sign.pdf`, { type: 'application/pdf' })
  const message = messageFor({ title, sender: sender.name, to: first.name, code, app: new URL('.', window.location.href).href })
  const shares = !!navigator.canShare?.({ files: [file] })
  const phone = !mine && shares && window.matchMedia('(pointer: coarse)').matches // where sharing is how files are sent
  const share = () => {
    setSaid('')
    navigator.share({ files: [file], title: message.subject, text: message.body }).catch((error: unknown) => {
      // Closing the share sheet, or asking for a second one, is no failure.
      if (error instanceof DOMException && ['AbortError', 'InvalidStateError'].includes(error.name)) return
      setSaid("Sharing didn't work. Save the PDF and attach it to an email instead.")
    })
  }
  const copy = () =>
    void navigator.clipboard.writeText(message.body).then(
      () => setSaid('Message copied.'),
      () => setSaid("The browser didn't let OpenInk copy the message."),
    )
  const save = () => {
    download(file, file.name)
    setSaid(`“${file.name}” is in your downloads.`)
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle ref={heading} tabIndex={-1} className="outline-none [overflow-wrap:anywhere]">
          {mine ? 'You sign first' : `Now send it to ${first.name}`}
        </DialogTitle>
        <DialogDescription className="text-pretty [overflow-wrap:anywhere]">
          {mine ? 'Save the PDF, open it in OpenInk and sign it. ' : 'OpenInk has no server, so it goes from you. '}
          {rest.length > 0 && `After ${mine ? 'you' : first.name}, it goes on to ${list(rest.map(({ name }) => name))}.`}
        </DialogDescription>
      </DialogHeader>
      {removed.length > 0 && <p className="text-pretty">{leavesOut(removed)}</p>}
      {phone && (
        <Button size="lg" onClick={share}>
          Share the PDF…
        </Button>
      )}
      {mine ? (
        <Button className="justify-self-start" onClick={save}>
          Save the PDF
        </Button>
      ) : (
        <div className="grid gap-2">
          {phone && <p className="text-muted-foreground">Or send it by email yourself:</p>}
          <ol className="grid gap-3">
            <Step at={1} says="Save the PDF to this device.">
              <Button variant={phone ? 'outline' : 'default'} onClick={save}>
                Save the PDF
              </Button>
            </Step>
            <Step at={2} says="Open an email, already written. Then attach the PDF you saved: a web page can't do that for you.">
              <Button asChild variant="outline">
                <a href={draftOf(message, first)}>
                  <Mail className="size-5" strokeWidth={1.5} aria-hidden />
                  Write the email
                </a>
              </Button>
            </Step>
          </ol>
        </div>
      )}
      <div className="grid gap-1 rounded-lg bg-foreground/3 p-3 ring-1 ring-foreground/8">
        <p>
          Check code <strong className="font-medium whitespace-nowrap tabular-nums select-all">{code}</strong>
        </p>
        <p className="text-pretty text-muted-foreground">Whoever opens this PDF sees the same code. Compare it by phone to be sure that nobody swapped the file.</p>
      </div>
      <p role="status" className="text-pretty [overflow-wrap:anywhere] empty:absolute">
        {said}
      </p>
      <PickerFooter>
        {shares && !phone && (
          <Button variant="outline" onClick={share}>
            Share…
          </Button>
        )}
        <Button variant="outline" onClick={copy}>
          Copy message
        </Button>
        <Button variant="outline" onClick={onClose}>
          Done
        </Button>
      </PickerFooter>
    </>
  )
}

function Step({ at, says, children }: { at: number; says: string; children: React.ReactNode }) {
  return (
    <li className="grid grid-cols-[auto_1fr] items-start gap-x-3 gap-y-2">
      <span aria-hidden className="grid size-6 place-content-center rounded-full bg-foreground/8 text-xs font-medium tabular-nums">
        {at}
      </span>
      <p className="text-pretty">{says}</p>
      <div className="col-start-2">{children}</div>
    </li>
  )
}
