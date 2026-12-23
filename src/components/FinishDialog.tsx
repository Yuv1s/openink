import { useEffect, useId, useRef, useState, type ComponentProps, type FormEvent } from 'react'
import { useStore } from 'zustand'
import { problemWith } from '@/certificate'
import { PickerFooter } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { download } from '@/lib/download'
import type { Editor } from '@/lib/edit/editor'
import { emptyPages, type Item, type ItemType } from '@/lib/edit/items'
import type { Removed } from '@/lib/export'
import { getCertificate, StoreError, type CertificateRecord, type PageRecord, type Profile } from '@/lib/store'
import { explain, OpenError, signedName, type FinishChoices, type Finished } from '@/opening'

const COUNTED: Record<ItemType, [one: string, more: string]> = {
  signature: ['signature', 'signatures'],
  initials: ['set of initials', 'sets of initials'],
  date: ['date', 'dates'],
  name: ['name', 'names'],
  email: ['email', 'emails'],
  company: ['company', 'companies'],
  title: ['job title', 'job titles'],
}

const LEFT_OUT: Record<Removed, string> = {
  scripts: 'scripts',
  actions: 'buttons and links that run something or send data',
  xfa: 'an XFA form (most apps no longer show these)',
  media: 'media (video, sound or 3D)',
  files: 'attached files',
  signatures: 'earlier digital signatures (any change breaks them)',
  notes: 'notes or filled-in fields that would cover what you added',
}

const list = (parts: string[]) => new Intl.ListFormat('en').format(parts)

/** What is on how many pages, in words. */
function summary(items: readonly Item[]) {
  const counts = Object.entries(COUNTED).flatMap(([type, [one, more]]) => {
    const count = items.filter((item) => item.type === type).length
    return count ? [`${count} ${count === 1 ? one : more}`] : []
  })
  const pages = new Set(items.map(({ pageId }) => pageId)).size
  return `${list(counts)} on ${pages} ${pages === 1 ? 'page' : 'pages'}.`
}

function whyNot(error: unknown, certificate?: CertificateRecord) {
  if (error instanceof OpenError && error.reason === 'other-certificate' && certificate) {
    return `Another tab has just set up the seal for “${certificate.name}” (${certificate.email}). If that's right, finish again.`
  }
  if (error instanceof OpenError || error instanceof StoreError) return explain(error)
  return "OpenInk couldn't make the signed copy. Your document is still here and unchanged. Try again."
}

interface FinishDialogProps {
  open: boolean
  editor: Editor
  pages: readonly PageRecord[]
  title: string
  /** It took a password to open. */
  locked: boolean
  profile?: Profile
  onProfile: (change: Profile) => void
  finish: (choices: FinishChoices, signal: AbortSignal) => Promise<Finished>
  onClose: () => void
  onClosed: () => void
}

/** S4: what is about to be finished, then the download. */
export function FinishDialog({ open, onClose, onClosed, ...rest }: FinishDialogProps) {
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
        <Finish {...rest} open={open} onClose={onClose} />
      </DialogContent>
    </Dialog>
  )
}

function Finish({ open, editor, pages, title, locked, profile, onProfile, finish, onClose }: Omit<FinishDialogProps, 'onClosed'>) {
  const { items, saved, problem } = useStore(editor.state)
  const [state, setState] = useState<'ready' | 'working' | Finished>('ready')
  const [failure, setFailure] = useState('')
  const [certificate, setCertificate] = useState<CertificateRecord | 'none'>() // undefined until it is known
  const [seal, setSeal] = useState(true)
  const [owner, setOwner] = useState({ name: profile?.name ?? '', email: profile?.email ?? '' })
  const [location, setLocation] = useState('')
  const [wrong, setWrong] = useState<ReturnType<typeof problemWith>>({})
  const working = useRef<AbortController>(undefined)
  const done = useRef<HTMLButtonElement>(null)
  const id = useId()
  const name = signedName(title)
  const asks = seal && certificate === 'none'
  useEffect(() => {
    // Unread, it counts as none: finishing reads it again, and says so if that fails.
    getCertificate().then((known) => setCertificate(known ?? 'none'), () => setCertificate('none'))
  }, [])
  useEffect(() => () => working.current?.abort(), [open]) // closing it calls it off, before it has faded out
  useEffect(() => {
    if (typeof state === 'object') done.current?.focus()
  }, [state])

  const start = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!open || state === 'working' || !saved || !certificate) return
    let signer = profile?.name ?? ''
    let sealing: FinishChoices['seal']
    if (seal) {
      const { name, email } = certificate === 'none' ? { name: owner.name.trim(), email: owner.email.trim() } : certificate
      if (certificate === 'none') {
        const problems = problemWith({ name, email })
        setWrong(problems)
        const first = problems.name ? 'name' : problems.email && 'email'
        if (first) return (event.currentTarget.elements.namedItem(first) as HTMLElement).focus()
        onProfile({ name, email })
        signer = name
      }
      sealing = { name, email, location: location.trim() }
    }
    const { signal } = (working.current = new AbortController())
    setState('working')
    setFailure('')
    try {
      const written = await finish({ signer, seal: sealing }, signal)
      if (signal.aborted) return
      download(written.pdf, name)
      setState(written)
    } catch (error) {
      const known = await getCertificate().catch(() => undefined) // it may be there now, whatever went wrong after
      if (signal.aborted) return
      if (known) setCertificate(known)
      setFailure(whyNot(error, known))
      setState('ready')
    }
  }

  if (typeof state === 'object') {
    return (
      <>
        <DialogHeader id={id}>
          <DialogTitle>Your signed PDF is ready</DialogTitle>
          <DialogDescription className="text-pretty [overflow-wrap:anywhere]">“{name}” is in your downloads.</DialogDescription>
        </DialogHeader>
        {state.removed.length > 0 && (
          <p className="text-pretty">The copy leaves out {list(state.removed.map((what) => LEFT_OUT[what]))}.</p>
        )}
        {!state.kept && <p className="text-pretty">There wasn't room to save a copy in OpenInk, so keep the downloaded file safe.</p>}
        <PickerFooter>
          <Button variant="outline" onClick={() => download(state.pdf, name)}>
            Download again
          </Button>
          <Button ref={done} aria-describedby={id} onClick={onClose}>
            Done
          </Button>
        </PickerFooter>
      </>
    )
  }

  const empty = emptyPages(items, pages)
  return (
    <form noValidate onSubmit={start} className="grid gap-4 short:gap-2">
      <DialogHeader>
        <DialogTitle>Finish and download</DialogTitle>
        <DialogDescription className="text-pretty">
          {items.length ? summary(items) : 'Nothing is on this document yet. Add your signature first.'}
        </DialogDescription>
      </DialogHeader>
      {items.length > 0 && (
        <div className="grid gap-3 text-pretty">
          {empty && (
            <p>
              Nothing is on {/[,–]/.test(empty) ? 'pages' : 'page'} {empty}.
            </p>
          )}
          {locked && <p>This PDF has a password. The signed copy won't have one. OpenInk won't keep that copy, so look after the download.</p>}
          <div className="grid gap-1">
            <label className="flex items-center gap-2.5 font-medium pointer-coarse:min-h-11">
              <input
                type="checkbox"
                checked={seal}
                onChange={(event) => setSeal(event.target.checked)}
                aria-describedby={`${id}-seal`}
                className="size-4 accent-primary outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              />
              Seal with a digital signature
            </label>
            <p id={`${id}-seal`} className="text-muted-foreground">
              Many PDF apps can then tell if the file was changed after you signed it.
            </p>
          </div>
          {asks && (
            <>
              <p>Your name and email go into the seal, and anyone with the file can read them. OpenInk remembers them on this device.</p>
              <Field
                label="Full name"
                name="name"
                aria-required
                autoComplete="name"
                value={owner.name}
                problem={wrong.name}
                onValue={(name) => {
                  setOwner({ ...owner, name })
                  setWrong({ ...wrong, name: undefined })
                }}
              />
              <Field
                label="Email"
                name="email"
                aria-required
                type="email"
                autoComplete="email"
                value={owner.email}
                problem={wrong.email}
                onValue={(email) => {
                  setOwner({ ...owner, email })
                  setWrong({ ...wrong, email: undefined })
                }}
              />
            </>
          )}
          {seal && <Field label="Signed at (optional)" name="place" placeholder="Mumbai, India" maxLength={100} value={location} onValue={setLocation} />}
          {seal && typeof certificate === 'object' && profile?.name && profile.name !== certificate.name && (
            <p className="[overflow-wrap:anywhere]">
              The seal will say “{certificate.name}”, not “{profile.name}”. It keeps the name it was first made with.
            </p>
          )}
          <p className="text-muted-foreground">By finishing, you agree this is your legal electronic signature.</p>
        </div>
      )}
      <p role="status" className="text-pretty [overflow-wrap:anywhere] empty:absolute">
        {state === 'working' && <span className="sr-only">Making your PDF…</span>}
        {failure}
        {!saved && problem ? "Your last changes aren't saved yet. Close this and choose Try again to save them." : ''}
      </p>
      <PickerFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {items.length ? 'Cancel' : 'Close'}
        </Button>
        {items.length > 0 && (
          <Button type="submit" aria-disabled={state === 'working' || !saved || !certificate}>
            {state === 'working' ? 'Making your PDF…' : 'Finish and download'}
          </Button>
        )}
      </PickerFooter>
    </form>
  )
}

interface FieldProps extends Omit<ComponentProps<'input'>, 'onChange'> {
  label: string
  problem?: string
  onValue: (value: string) => void
}

function Field({ label, problem, onValue, ...input }: FieldProps) {
  const id = useId()
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      <Input
        {...input}
        id={id}
        onChange={(event) => onValue(event.target.value)}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem && `${id}-problem`}
      />
      {problem && (
        <p id={`${id}-problem`} className="text-destructive">
          {problem}
        </p>
      )}
    </div>
  )
}
