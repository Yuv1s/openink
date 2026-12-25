import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { useStore } from 'zustand'
import { day, hasEnded, problemWith, signingKeyOf, unlock } from '@/certificate'
import { Field, Tick } from '@/components/Field'
import { PickerFooter } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { download } from '@/lib/download'
import type { Editor } from '@/lib/edit/editor'
import { filledIn, isMissing } from '@/lib/edit/form'
import { emptyPages, namePages, type Item, type ItemType } from '@/lib/edit/items'
import { openSpots, type PageSpot } from '@/lib/edit/spots'
import { textOf } from '@/lib/edit/text'
import type { Removed } from '@/lib/export'
import type { OpenPdf } from '@/lib/render'
import { CertificateError } from '@/lib/sign/problem'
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
  text: ['text', 'texts'],
  check: ['checkmark', 'checkmarks'],
  cross: ['cross', 'crosses'],
  whiteout: ['whiteout', 'whiteouts'],
  highlight: ['highlight', 'highlights'],
  image: ['image', 'images'],
  drawing: ['drawing', 'drawings'],
}

const LEFT_OUT: Record<Removed, string> = {
  scripts: 'scripts',
  actions: 'buttons and links that run something or send data',
  xfa: 'an old kind of form (XFA) that most apps no longer show',
  media: 'media (video, sound or 3D)',
  files: 'attached files',
  signatures: 'earlier digital signatures (any change breaks them)',
  portfolio: 'the portfolio view that lists its files',
  notes: "notes or filled-in fields that would cover what you added, or that OpenInk can't draw",
  'covered-files': 'attached files whose icons were where you added something',
}

const leavesOut = (what: readonly Removed[]) => `The copy leaves out ${list(what.map((one) => LEFT_OUT[one]))}.`

const list = (parts: string[]) => new Intl.ListFormat('en').format(parts)

const MOST_LISTED = 100 // attached files: a PDF can have a million

/** What was placed, and how many form fields were filled in, on so many pages. */
function summary(items: readonly Item[], fields: number, pages: number) {
  const counts = Object.entries(COUNTED).flatMap(([type, [one, more]]) => {
    const count = items.filter((item) => item.type === type).length
    return count ? [`${count} ${count === 1 ? one : more}`] : []
  })
  if (fields) counts.push(`${fields} form ${fields === 1 ? 'field' : 'fields'}`)
  return `${list(counts)} on ${pages} ${pages === 1 ? 'page' : 'pages'}.`
}

function whyNot(error: unknown, certificate?: CertificateRecord) {
  if (error instanceof OpenError && error.reason === 'other-certificate' && certificate) {
    const { name, email } = certificate
    return `Another tab has just set up the seal for “${name}”${email && ` (${email})`}. If that's right, choose Finish and download again.`
  }
  if (error instanceof OpenError || error instanceof StoreError) return explain(error)
  if (error instanceof CertificateError) return "This certificate and its key don't belong together. Import your certificate again in Settings."
  return "OpenInk couldn't make the signed copy. Your document is still here and unchanged. Try again."
}

interface FinishDialogProps {
  open: boolean
  editor: Editor
  pages: readonly PageRecord[]
  /** The spots the person was shown, filled in or not. */
  suggested: readonly PageSpot[]
  title: string
  /** It took a password to open. */
  locked: boolean
  pdf: Pick<OpenPdf, 'files' | 'form' | 'redraws' | 'removes'>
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

function Finish({ open, editor, pages, suggested, title, locked, pdf: { files, form, redraws, removes }, profile, onProfile, finish, onClose }: Omit<FinishDialogProps, 'onClosed'>) {
  const { items, values, saved, problem } = useStore(editor.state)
  const [state, setState] = useState<'ready' | 'working' | Finished>('ready')
  const [failure, setFailure] = useState('')
  const [certificate, setCertificate] = useState<CertificateRecord | 'none'>() // undefined until it is known
  const [seal, setSeal] = useState(true)
  const [flatten, setFlatten] = useState(profile?.flatten ?? true)
  const [keepFiles, setKeepFiles] = useState(false)
  const [owner, setOwner] = useState({ name: profile?.name ?? '', email: profile?.email ?? '' })
  const [location, setLocation] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [wrong, setWrong] = useState<ReturnType<typeof problemWith> & { passphrase?: string }>({})
  const working = useRef<AbortController>(undefined)
  const submit = useRef<HTMLButtonElement>(null)
  const done = useRef<HTMLButtonElement>(null)
  const id = useId()
  const name = signedName(title)
  const known = typeof certificate === 'object' ? certificate : undefined
  const ended = known?.kind === 'imported' && hasEnded(known) ? known : undefined
  const seals = seal && !ended
  const asks = seals && certificate === 'none'
  const opens = seals && known?.kind === 'imported' && !signingKeyOf(known) ? known : undefined // with its passphrase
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
    if (asks) {
      const [name, email] = [owner.name.trim(), owner.email.trim()]
      const problems = problemWith({ name, email })
      setWrong(problems)
      const first = problems.name ? 'name' : problems.email && 'email'
      if (first) return (event.currentTarget.elements.namedItem(first) as HTMLElement).focus()
      onProfile({ name, email })
      signer = name
      sealing = { name, email, location: location.trim() }
    } else if (seals && known) {
      sealing = { fingerprint: known.fingerprint, location: location.trim() }
    }
    const { signal } = (working.current = new AbortController())
    const { elements } = event.currentTarget
    submit.current?.focus() // the choices can't be changed now, so none can keep the focus
    setState('working')
    setFailure('')
    try {
      if (opens && !(await unlock(opens, passphrase))) {
        if (signal.aborted) return
        flushSync(() => {
          setWrong({ passphrase: 'Wrong passphrase.' })
          setState('ready')
        })
        return (elements.namedItem('passphrase') as HTMLElement).focus()
      }
      setPassphrase('')
      const written = await finish({ signer, flatten, keepFiles, seal: sealing }, signal)
      if (signal.aborted) return
      download(written.pdf, name)
      setState(written)
    } catch (error) {
      const now = await getCertificate().then((one) => one ?? 'none', () => undefined) // it may be there now, whatever went wrong after
      if (signal.aborted) return
      if (now) setCertificate(now)
      setFailure(whyNot(error, now === 'none' ? undefined : now))
      setState('ready')
    }
  }

  if (typeof state === 'object') {
    const file = new File([state.pdf], name, { type: 'application/pdf' })
    const share = () => {
      setFailure('')
      navigator.share({ files: [file] }).catch((error: unknown) => {
        // Closing the share sheet, or asking for a second one, is no failure.
        if (error instanceof DOMException && ['AbortError', 'InvalidStateError'].includes(error.name)) return
        setFailure("Sharing didn't work. Send the file from your downloads instead.")
      })
    }
    return (
      <>
        <DialogHeader id={id}>
          <DialogTitle>Your signed PDF is ready</DialogTitle>
          <DialogDescription className="text-pretty [overflow-wrap:anywhere]">OpenInk sent “{name}” to your downloads. If it isn't there, choose Download again.</DialogDescription>
        </DialogHeader>
        {state.removed.length > 0 && (
          <p className="text-pretty">{leavesOut(state.removed)}</p>
        )}
        {!state.kept && <p className="text-pretty">There wasn't room to save a copy in OpenInk, so keep the downloaded file safe.</p>}
        <p role="status" className="text-pretty empty:absolute">
          {failure}
        </p>
        <PickerFooter>
          {navigator.canShare?.({ files: [file] }) && (
            <Button variant="outline" onClick={share}>
              Share…
            </Button>
          )}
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

  const filled = filledIn(form.fields, values)
  const on = [...items, ...filled.map(({ field }) => pages[field.page])]
  const missing = isMissing(form, values.keys())
  const ready = on.length > 0 && !missing
  const empty = emptyPages(on, pages)
  const unfilled = openSpots(suggested, items)
  return (
    <form noValidate onSubmit={start} className="grid gap-4 short:gap-2">
      <DialogHeader>
        <DialogTitle>Finish and download</DialogTitle>
        <DialogDescription className="text-pretty">
          {missing
            ? explain(new OpenError('form-unread'))
            : on.length
              ? summary(items, new Set(filled.map(({ field }) => field.name)).size, new Set(on.map(({ pageId }) => pageId)).size)
              : 'Nothing is on this document yet. Add your signature first.'}
        </DialogDescription>
      </DialogHeader>
      {ready && (
        <fieldset disabled={state === 'working'} className="grid min-w-0 gap-3 text-pretty">
          {empty && <p>Nothing is on {empty}.</p>}
          {unfilled.length > 0 && (
            <p>
              {unfilled.length === 1 ? '1 suggested place is' : `${unfilled.length} suggested places are`} still empty, on {namePages(unfilled.map(({ page }) => page))}. That's fine if
              someone else fills {unfilled.length === 1 ? 'it' : 'them'} in.
            </p>
          )}
          {locked && <p>This document needs a password. The signed copy won't have one. OpenInk won't keep that copy, so look after the download.</p>}
          {removes.length > 0 && <p>{leavesOut(removes)}</p>}
          {ended ? (
            <p>Your certificate ended on {day(ended.validTo)}, so this copy won't have a digital signature. Import a new one in Settings to seal it.</p>
          ) : (
            <Tick label="Seal with a digital signature" checked={seal} onChecked={setSeal}>
              Many PDF apps can then tell if the file was changed after you signed it.
            </Tick>
          )}
          {opens && (
            <Field
              label="Certificate passphrase"
              name="passphrase"
              aria-required
              type="password"
              autoComplete="off"
              value={passphrase}
              problem={wrong.passphrase}
              onValue={(passphrase) => {
                setPassphrase(passphrase)
                setWrong({})
              }}
            />
          )}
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
          {seals && <Field label="Signed at (optional)" name="place" placeholder="Mumbai, India" maxLength={100} value={location} onValue={setLocation} />}
          {seals && known && profile?.name && profile.name !== known.name && (
            <p className="[overflow-wrap:anywhere]">
              The seal will say “{known.name}”, not “{profile.name}”. {known.kind === 'self' ? 'It keeps the name it was first made with.' : "That's the name in your certificate."}
            </p>
          )}
          {/* A form that is drawn anew would lose any script Helvetica hasn't got. */}
          {!redraws && (filled.length > 0 || items.some((item) => textOf(item) !== undefined)) && (
            <Tick label="Flatten" checked={flatten} onChecked={setFlatten}>
              Makes everything you added {filled.length > 0 && 'or filled in '}part of the page. If you turn this off,{' '}
              {filled.length > 0 ? 'the form fields, and any text and dates you added,' : 'text and dates you added'} can still be changed in other apps, unless something covers them.
            </Tick>
          )}
          {files.length > MOST_LISTED && <p>This PDF has {files.length.toLocaleString('en')} files attached, too many to list here, so the copy leaves them out.</p>}
          {files.length > 0 && files.length <= MOST_LISTED && (
            <div className="grid gap-1">
              <Tick label="Keep attached files" checked={keepFiles} onChecked={setKeepFiles}>
                {files.length === 1 ? 'The PDF has this file attached. ' : `The PDF has these ${files.length} files attached. `}
                OpenInk can't check what's inside, so the copy leaves {files.length === 1 ? 'it' : 'them'} out unless you tick this box.
              </Tick>
              <ul aria-label="Attached files" tabIndex={0} className="max-h-28 list-disc overflow-y-auto rounded-sm pl-5 outline-none [overflow-wrap:anywhere] focus-visible:ring-3 focus-visible:ring-ring/50">
                {files.map((file, index) => (
                  <li key={index}>
                    <bdi className="whitespace-pre-wrap">{file}</bdi>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-muted-foreground">By finishing, you agree this is your legal electronic signature.</p>
        </fieldset>
      )}
      <p role="status" className="text-pretty [overflow-wrap:anywhere] empty:absolute">
        {state === 'working' && <span className="sr-only">Making your PDF…</span>}
        {failure}
        {!saved && problem ? "Your last changes aren't saved yet. Close this and choose Try again to save them." : ''}
      </p>
      <PickerFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {ready ? 'Cancel' : 'Close'}
        </Button>
        {ready && (
          <Button ref={submit} type="submit" aria-disabled={state === 'working' || !saved || !certificate}>
            {state === 'working' ? 'Making your PDF…' : 'Finish and download'}
          </Button>
        )}
      </PickerFooter>
    </form>
  )
}
