import { useEffect, useRef, useState } from 'react'
import { CopyPlus } from 'lucide-react'
import { useStore } from 'zustand'
import { Field } from '@/components/Field'
import { GOES } from '@/components/goesTo'
import { leavesOut } from '@/components/leavesOut'
import { LinkSteps } from '@/components/LinkSteps'
import { SendSteps } from '@/components/SendSteps'
import { PickerFooter } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { Editor } from '@/lib/edit/editor'
import { hasLinks } from '@/lib/link/courier'
import { isSame, type AskProblem } from '@/lib/request/ask'
import type { Person } from '@/lib/request/layer'
import { MOST_NAME, MOST_PEOPLE } from '@/lib/request/manifest'
import { isOneAddress } from '@/lib/request/message'
import type { OpenPdf } from '@/lib/render'
import { StoreError, type Profile } from '@/lib/store'
import { cn } from '@/lib/utils'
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
      return "A field is partly off the page, or is for someone who isn't on the list. Close this and delete it, or undo your last change."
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

interface SendProps {
  editor: Editor
  title: string
  /** It took a password to open. */
  locked: boolean
  pdf: Pick<OpenPdf, 'removes'>
  profile?: Profile
  onProfile: (change: Profile) => void
  make: (what: { title: string; sender: Omit<Person, 'id'> }, signal: AbortSignal) => Promise<Request | AskProblem>
  /** Keeps what was made, to follow it from Home, and notes that it was sent once it `isOut`. */
  onSent: (made: Request, isOut: boolean) => Promise<void>
  /** Shows these items, once this has closed. */
  onShow: (ids: string[]) => void
  /** Keeps it as a template instead. */
  onTemplate: () => void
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
        className={cn('max-h-dvh overflow-y-auto short:gap-2 short:p-3', hasLinks && 'sm:max-w-md')}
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

function Send({ open, editor, title: called, locked, pdf, profile, onProfile, make, onSent, onShow, onTemplate, onClose }: Omit<SendDialogProps, 'onClosed'>) {
  const { items, people, saved, problem } = useStore(editor.state)
  const [title, setTitle] = useState(called)
  const [sender, setSender] = useState({ name: profile?.name ?? '', email: profile?.email ?? '' })
  const [wrong, setWrong] = useState<{ title?: string; name?: string; email?: string }>({})
  const [failure, setFailure] = useState('')
  const [notKept, setNotKept] = useState('')
  const [state, setState] = useState<'ready' | 'working' | { made: Request; byLink: boolean }>('ready')
  const working = useRef<AbortController>(undefined)
  const submit = useRef<HTMLButtonElement>(null)
  useEffect(() => () => working.current?.abort(), [open]) // closing it calls it off, before it has faded out

  if (typeof state === 'object') {
    const { made, byLink } = state
    const keep = () => {
      setNotKept('')
      onSent(made, true).catch((error: unknown) => setNotKept(explain(error)))
    }
    const steps = {
      pdf: made.pdf,
      manifest: made.manifest,
      done: 0,
      code: made.code,
      onHanded: keep,
      onLeaving: keep,
      onClose,
      children: (
        <>
          <p className="text-pretty">{byLink ? "It's on Home now" : "Once it's sent, saved or shared, it's on Home too"}, where you can see whose turn it is.</p>
          {notKept && (
            <p role="alert" className="text-pretty text-destructive">
              You have the PDF, but OpenInk couldn't put it on Home. {notKept}
            </p>
          )}
          {made.removed.length > 0 && <p className="text-pretty">{leavesOut(made.removed)}</p>}
        </>
      ),
    }
    return byLink ? <LinkSteps {...steps} keep={() => onSent(made, false)} /> : <SendSteps {...steps} />
  }

  const offersLink = hasLinks && !!people.length && !isSame(people[0], sender) // whoever signs first here has the PDF, and the link comes after
  const start = async (form: HTMLFormElement, byLink: boolean) => {
    if (!open || state === 'working' || !saved) return
    const from = { name: sender.name.trim(), email: sender.email.trim() }
    const problems = {
      ...(!title.trim() && { title: 'Give it a name they will know.' }),
      ...(!from.name && { name: 'Enter your name.' }),
      ...(from.email && !isOneAddress(from.email) && { email: 'Enter an email like name@example.com.' }),
    }
    setWrong(problems)
    const [first] = Object.keys(problems)
    if (first) return (form.elements.namedItem(first) as HTMLElement).focus()
    onProfile({ name: from.name, ...(from.email && { email: from.email }) })
    const { signal } = (working.current = new AbortController())
    submit.current?.focus() // the fields go off, so none can keep the focus
    setState('working')
    setFailure('')
    try {
      const made = await make({ title, sender: from }, signal)
      if (signal.aborted) return
      if (!('why' in made)) return setState({ made, byLink })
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
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        void start(event.currentTarget, offersLink)
      }}
      className="grid min-w-0 grid-cols-1 gap-4 short:gap-2"
    >
      <DialogHeader>
        <DialogTitle>Send for signing</DialogTitle>
        <DialogDescription className="text-pretty">OpenInk makes a {offersLink ? 'link for them to sign with' : 'PDF for them to sign'}. You send it to them yourself.{offersLink && ` ${GOES}`}</DialogDescription>
      </DialogHeader>
      <fieldset disabled={state === 'working'} className="grid min-w-0 grid-cols-1 gap-3 text-pretty">
        <ol aria-label="Who signs, in order" className="grid grid-cols-1 gap-1.5">
          {people.map(({ id, name, role, ink }, at) => {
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
                <span className="min-w-0 truncate font-medium">{name || role}</span>
                <span className={count ? 'ml-auto shrink-0 text-muted-foreground tabular-nums' : 'ml-auto shrink-0 text-destructive'}>
                  {count ? `${count} ${count === 1 ? 'field' : 'fields'}` : 'No fields yet'}
                </span>
              </li>
            )
          })}
        </ol>
        <Button type="button" variant="ghost" className="-ml-2 justify-self-start" onClick={onTemplate}>
          <CopyPlus className="size-5" strokeWidth={1.5} aria-hidden />
          Keep as a template
        </Button>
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
        {offersLink && (
          <Button type="button" variant="outline" aria-disabled={state === 'working' || !saved} onClick={(event) => void start(event.currentTarget.form!, false)}>
            Send the PDF instead
          </Button>
        )}
        <Button ref={submit} type="submit" aria-disabled={state === 'working' || !saved}>
          {state === 'working' ? 'Making the PDF…' : offersLink ? 'Make the link' : 'Make the PDF'}
        </Button>
      </PickerFooter>
    </form>
  )
}
