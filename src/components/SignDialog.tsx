import { useEffect, useRef, useState, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { day, hasEnded, problemWith, signingKeyOf, unlock } from '@/certificate'
import { Field } from '@/components/Field'
import { LinkSteps } from '@/components/LinkSteps'
import { whyNot } from '@/components/whyNot'
import { PickerFooter } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { hasLinks } from '@/lib/link/courier'
import { readable } from '@/lib/outside'
import { goesBack } from '@/lib/request/ask'
import type { Signing } from '@/lib/request/sign'
import { getCertificate, listLinks, type CertificateRecord } from '@/lib/store'
import { cn } from '@/lib/utils'
import { inUse } from '@/links'
import { CONSENT, handedOver, signRequest, type Asked } from '@/opening'

interface Signed {
  pdf: Blob
  kept: boolean
  /** The address of the link it goes back through. */
  back?: string
}

interface SignDialogProps {
  open: boolean
  request: Asked
  /** What the person filled in, painted once they finish. */
  filled: () => Signing['turn']['filled']
  onClose: () => void
  onSigned: () => void
  onClosed: () => void
}

/** A person's turn is finished here, then the file goes on. */
export function SignDialog({ open, request, filled, onClose, onSigned, onClosed }: SignDialogProps) {
  const [signed, setSigned] = useState<Signed>()
  const { manifest, turns, code } = request
  const close = signed ? onSigned : onClose
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        showCloseButton={false}
        className={cn('max-h-dvh overflow-y-auto short:gap-2 short:p-3', hasLinks && 'sm:max-w-md')}
        onInteractOutside={(event) => signed && event.preventDefault()}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onClosed()
        }}
      >
        {signed ? (
          <LinkSteps
            pdf={signed.pdf}
            loose={signed.kept ? undefined : request.id}
            back={signed.back}
            manifest={manifest}
            done={turns.length + 1}
            code={code}
            onHanded={() => handedOver(request.id)}
            onTaken={close}
            onClose={close}
          >
            {!signed.kept && <NoRoom />}
          </LinkSteps>
        ) : (
          <Finish {...{ open, request, filled, onClose, onSigned }} onDone={setSigned} />
        )}
      </DialogContent>
    </Dialog>
  )
}

/** The signed PDF is in this page only. */
export const NoRoom = () => <p className="text-pretty">There wasn't room to save your signed PDF in OpenInk, so save it now and keep the file safe.</p>

type FinishProps = Pick<SignDialogProps, 'open' | 'request' | 'filled' | 'onClose' | 'onSigned'> & { onDone: (signed: Signed) => void }

function Finish({ open, request, filled, onClose, onSigned, onDone }: FinishProps) {
  const { manifest, turns } = request
  const person = manifest.people[turns.length]
  const next = manifest.people.at(turns.length + 1)
  const [state, setState] = useState<'ready' | 'working'>('ready')
  const [failure, setFailure] = useState('')
  const [certificate, setCertificate] = useState<CertificateRecord | 'none'>() // undefined until it is known
  const [back, setBack] = useState<Signed['back']>()
  const [owner, setOwner] = useState({ name: person.name, email: person.email })
  const [passphrase, setPassphrase] = useState('')
  const [wrong, setWrong] = useState<ReturnType<typeof problemWith> & { passphrase?: string }>({})
  const working = useRef<AbortController>(undefined)
  const submit = useRef<HTMLButtonElement>(null)
  const known = typeof certificate === 'object' ? certificate : undefined
  const ended = known?.kind === 'imported' && hasEnded(known) ? known : undefined
  const opens = known?.kind === 'imported' && !signingKeyOf(known) ? known : undefined // with its passphrase
  useEffect(() => {
    // Unread, either counts as none: signing reads the certificate again, and says so if that fails.
    const link = hasLinks ? listLinks(manifest.id).then(inUse, () => undefined) : undefined
    void Promise.all([getCertificate().catch(() => undefined), link]).then(([known, link]) => {
      setBack(typeof link === 'object' && link.state === 'live' && goesBack(link, manifest, turns.length + 1) ? link.address : undefined)
      setCertificate(known ?? 'none')
    })
  }, [manifest, turns])
  useEffect(() => () => working.current?.abort(), [open]) // closing it calls it off, before it has faded out

  const start = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!open || state === 'working' || !certificate || ended) return
    const { elements } = event.currentTarget
    const mine = { name: owner.name.trim(), email: owner.email.trim() }
    if (!known) {
      const problems = problemWith(mine)
      setWrong(problems)
      const first = problems.name ? 'name' : problems.email && 'email'
      if (first) return (elements.namedItem(first) as HTMLElement).focus()
    }
    const { signal } = (working.current = new AbortController())
    submit.current?.focus() // the fields go off, so none can keep the focus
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
      const signed = await signRequest(request, filled(), known ? { fingerprint: known.fingerprint } : mine, signal, back)
      if (signal.aborted) onSigned() // called off too late: it is signed, and the screen has to say so
      else flushSync(() => onDone({ ...signed, back })) // at once, or closing it just now would leave the screen as if nothing was signed
    } catch (error) {
      const now = await getCertificate().then((one) => one ?? 'none', () => undefined) // it may be there now, whatever went wrong after
      if (signal.aborted) return
      if (now) setCertificate(now)
      setFailure(whyNot(error, now === 'none' ? undefined : now, true))
      setState('ready')
    }
  }

  return (
    <form noValidate onSubmit={start} className="grid gap-4 short:gap-2">
      <DialogHeader>
        <DialogTitle>Finish signing</DialogTitle>
        <DialogDescription className="text-pretty [overflow-wrap:anywhere]">
          {!next
            ? `You are the last to sign. Then it goes back ${back ? 'through the link, to whoever sent it to you' : `to ${readable(manifest.sender.name)}`}.`
            : back
              ? `It goes back through the link, to whoever sent it to you, and then you send it on to ${readable(next.name)}.`
              : `Then you send it on to ${readable(next.name)}.`}{' '}
          It can't be changed after this.
        </DialogDescription>
      </DialogHeader>
      <fieldset disabled={state === 'working'} className="grid min-w-0 gap-3 text-pretty">
        {ended && <p>Your certificate ended on {day(ended.validTo)}, so it can't sign this. Import a new one or make one in Settings. What you filled in here isn't kept while you do.</p>}
        {opens && !ended && (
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
        {certificate === 'none' && (
          <>
            <p>Your name and email go into your digital signature, and anyone with the file can read them. OpenInk remembers them on this device.</p>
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
        {known && !ended && known.name !== person.name && (
          <p className="[overflow-wrap:anywhere]">
            Your digital signature will say “{known.name}”, not “{readable(person.name)}”. {known.kind === 'self' ? 'It keeps the name it was first made with.' : "That's the name in your certificate."}
          </p>
        )}
        <p className="text-muted-foreground">{CONSENT}</p>
      </fieldset>
      <p role="status" className="text-pretty [overflow-wrap:anywhere] empty:absolute">
        {state === 'working' && <span className="sr-only">Signing…</span>}
        {failure}
      </p>
      <PickerFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        {!ended && (
          <Button ref={submit} type="submit" aria-disabled={state === 'working' || !certificate}>
            {state === 'working' ? 'Signing…' : back ? 'Finish and send back' : 'Finish'}
          </Button>
        )}
      </PickerFooter>
    </form>
  )
}
