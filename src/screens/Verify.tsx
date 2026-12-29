import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, CircleHelp, ShieldAlert, ShieldCheck, ShieldX, type LucideIcon } from 'lucide-react'
import { DropZone } from '@/components/DropZone'
import { Button } from '@/components/ui/button'
import { printedId } from '@/lib/edit/text'
import { download } from '@/lib/download'
import { readable } from '@/lib/outside'
import { namedOtherwise } from '@/lib/request/message'
import type { CheckedSignature, Status } from '@/lib/sign/verify'
import { cn } from '@/lib/utils'
import { explain, verifyFile, type Verified } from '@/opening'

const LOOKS: Record<Status, { title: string; Icon: LucideIcon; color: string }> = {
  valid: { title: 'Valid, unchanged', Icon: ShieldCheck, color: 'text-green-700 dark:text-green-400' },
  changed: { title: 'Changed after signing', Icon: ShieldAlert, color: 'text-destructive' },
  invalid: { title: 'Invalid signature', Icon: ShieldX, color: 'text-destructive' },
  unknown: { title: "Couldn't check", Icon: CircleHelp, color: 'text-muted-foreground' },
}

function meaning({ status, later, why, signer }: CheckedSignature): string {
  switch (status) {
    case 'valid':
      return 'Nothing in this file has changed since it was signed.'
    case 'invalid':
      return "The signed content matches, but the signature wasn't made with the certificate it names. OpenInk can't tell who made it."
    case 'changed':
      if (later === 'signed')
        return "What was signed is still in the file, and the file was signed again after that. OpenInk doesn't check what else the later signers changed."
      if (later === 'removed') return 'What was signed is still in the file, but a later change took this signature off the document.'
      if (later === 'unsigned') return "What was signed is still in the file, but something was added later that this signature doesn't cover."
      return signer ? 'The signed part of the file has changed.' : "The signed part of the file doesn't match, and neither does the signature. OpenInk can't tell who made it."
    case 'unknown':
      if (why === 'weak') return 'This signature was made in an old way that is no longer safe to rely on.'
      if (why === 'unsupported') return "OpenInk can't check this kind of signature yet."
      return "The signature is damaged, or built in a way OpenInk can't reliably read."
  }
}

const NONE = 'No digital signatures'

type Result = Verified

const PROBLEMS: Record<NonNullable<Result['problem']>, string> = {
  locked: "This PDF is protected with a password, so OpenInk can't check its signatures.",
  unclear: "This PDF is damaged, or built in a way OpenInk can't reliably read. It may or may not be signed.",
  unfinished: "OpenInk couldn't finish checking this PDF. It may or may not be signed.",
}

const verdictOf = ({ signatures, problem, request }: Result) =>
  typeof request === 'object' ? `${request.turns.length} of ${request.manifest.people.length} signed` : problem ? LOOKS.unknown.title : signatures.map(({ status }) => LOOKS[status].title).join(', ') || NONE

/** S5: who signed a PDF, and whether it changed since. */
export function Verify() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [result, setResult] = useState<Result & { name: string }>()
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    document.title = 'Verify a PDF · OpenInk'
    return () => void (document.title = 'OpenInk')
  }, [])
  useEffect(() => heading.current?.focus(), [result])

  const check = async (file: File) => {
    setError(undefined)
    setResult(undefined) // so what is on screen is never about another file
    setBusy(true)
    try {
      setResult({ ...(await verifyFile(file)), name: file.name })
    } catch (error) {
      setError(explain(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col px-4 sm:px-8">
      <header className="flex h-16 shrink-0 items-center gap-2">
        <Button asChild variant="ghost" className="-ml-2">
          <a href="#/">
            <ArrowLeft className="size-5" strokeWidth={1.5} aria-hidden />
            <span className="max-sm:sr-only">Home</span>
          </a>
        </Button>
        <h1 className="text-lg font-semibold">Verify a PDF</h1>
      </header>

      <main className="flex flex-1 flex-col gap-8 pt-2 pb-12 sm:pt-6">
        <p className="text-pretty text-muted-foreground">See who signed a PDF, and whether anything changed since.</p>
        {result && (
          <section aria-labelledby="result" className="grid gap-4">
            <h2 id="result" ref={heading} tabIndex={-1} className="font-medium wrap-anywhere outline-none">
              <bdi>{result.name}</bdi>
              <span className="sr-only">: {verdictOf(result)}</span>
            </h2>
            {result.request && <Request request={result.request} />}
            {result.problem ? (
              <Outcome status="unknown">{PROBLEMS[result.problem]}</Outcome>
            ) : typeof result.request === 'object' && !result.request.turns.length ? null : result.signatures.length === 0 ? (
              <div className="grid gap-1 rounded-lg bg-card p-5 ring-1 ring-foreground/8">
                <h3 className="font-semibold">{NONE}</h3>
                <p className="text-sm text-pretty text-muted-foreground">
                  A digital signature is data in the file that shows whether it changed. A picture of a signature has none, so it can't be checked.
                </p>
              </div>
            ) : (
              <ol className="grid gap-4">
                {result.signatures.map((signature, at) => (
                  <li key={at}>
                    <Signature signature={signature} followed={typeof result.request === 'object'} />
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}
        <DropZone
          drop={result ? 'Drop another PDF to check it' : 'Drop a signed PDF here'}
          tap={result ? 'Check another PDF' : 'Choose a signed PDF'}
          busy={busy ? 'Checking…' : undefined}
          release="Drop it to check"
          error={error}
          small={!!result}
          onFile={(file) => void check(file)}
        />
      </main>

      <footer className="pb-6 text-center text-sm text-muted-foreground">Your files stay on this device unless you send them.</footer>
    </div>
  )
}

/** Who was asked to sign, and the document as each of them signed it. */
function Request({ request }: { request: NonNullable<Verified['request']> }) {
  if (typeof request === 'string') {
    return (
      <Outcome status="unknown" title={request === 'changed' ? "Couldn't confirm who has signed" : undefined}>
        {request === 'changed'
          ? "This PDF asked people to sign one after another, but something else in it was changed. Ask the sender for a new one."
          : "This PDF asks people to sign in turn, and OpenInk couldn't finish checking that. Try again."}
      </Outcome>
    )
  }
  const { manifest, turns } = request
  const { people, sender } = manifest
  const name = readable(manifest.title)
  return (
    <div className="grid gap-4 rounded-lg bg-card p-5 text-sm ring-1 ring-foreground/8">
      <div className="grid gap-1">
        <h3 className="text-lg leading-7 font-semibold">{`${turns.length} of ${people.length} signed`}</h3>
        <p className="text-pretty text-muted-foreground wrap-anywhere">
          The file says {readable(sender.name)} asked for this. Each person only filled in their own fields. OpenInk can't confirm who they are.
        </p>
      </div>
      <ol className="grid gap-4">
        {people.map((person, at) => {
          const turn = turns.at(at)
          const who = readable(person.name)
          const otherwise = namedOtherwise(person, turn?.signer)
          return (
            <li key={person.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <div className="min-w-0 wrap-anywhere">
                <p className="font-medium">
                  {who}
                  {person.email && <span className="font-normal text-muted-foreground"> · {readable(person.email)}</span>}
                </p>
                <p className="text-pretty text-muted-foreground">
                  {turn ? `Signed ${WHEN.format(turn.at)}, by their own clock.` : 'Has not signed yet.'}
                  {otherwise && ` Their ${otherwise}`}
                </p>
              </div>
              {turn && (
                <Button variant="outline" aria-label={`Save as signed by ${who}`} onClick={() => download(turn.pdf, `${name} - as ${who} signed it.pdf`)}>
                  Save as signed
                </Button>
              )}
            </li>
          )
        })}
      </ol>
    </div>
  )
}

function Outcome({ status, title: called, id, children }: { status: Status; title?: string; id?: string; children: ReactNode }) {
  const { Icon, color } = LOOKS[status]
  const title = called ?? LOOKS[status].title
  return (
    <div className="flex gap-4 rounded-lg bg-card p-5 ring-1 ring-foreground/8">
      <Icon className={cn('size-7 shrink-0', color)} strokeWidth={1.5} aria-hidden />
      <div className="min-w-0 flex-1">
        <h3 id={id} className={cn('text-lg leading-7 font-semibold', color)}>
          {title}
        </h3>
        <div className="mt-1 grid gap-5 text-sm text-pretty">{children}</div>
      </div>
    </div>
  )
}

const WHEN = new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeStyle: 'short' })

function Signature({ signature, followed }: { signature: CheckedSignature; /** It is in a request that was judged, so what came after it is known. */ followed: boolean }) {
  const { status, signer, time, location, covers, sessionId } = signature
  const id = useId()
  const goesOn = followed && status === 'changed'
  return (
    <article aria-labelledby={id}>
      <Outcome status={goesOn ? 'valid' : status} title={goesOn ? 'Valid, then signed by others' : undefined} id={id}>
        <p>{goesOn ? 'Nothing this person signed has changed. The people after them only filled in and signed their own fields.' : meaning(signature)}</p>
        <dl className="grid gap-4 tabular-nums">
          {signer && (
            <Fact
              name="Signed by"
              note={signer.issuer === undefined ? "Self-declared. OpenInk can't confirm who this is." : <>Issued by <bdi>{signer.issuer || 'someone unnamed'}</bdi>, not checked by OpenInk.</>}
            >
              <bdi>{signer.name || 'No name given'}</bdi>
              {signer.email && (
                <>
                  {' · '}
                  <bdi>{signer.email}</bdi>
                </>
              )}
            </Fact>
          )}
          {time !== undefined && (
            <Fact name="When" note={signature.outdated ? "Claimed by the signer. Their certificate wasn't valid then." : 'Claimed by the signer.'}>
              <time dateTime={new Date(time).toISOString()}>{WHEN.format(time)}</time>
            </Fact>
          )}
          {location && (
            <Fact name="Where" note="Claimed by the signer.">
              <bdi>{location}</bdi>
            </Fact>
          )}
          {sessionId && <Fact name="Signature ID" note="Claimed by the signer.">{printedId(sessionId)}</Fact>}
          {status === 'valid' && <Fact name="Covers">The whole file</Fact>}
          {status !== 'valid' && covers && covers.of > 1 && <Fact name="Covers">{`Version ${covers.state} of ${covers.of} of this file`}</Fact>}
          {signer && <Fact name="Certificate withdrawn?">Not checked (offline)</Fact>}
        </dl>
      </Outcome>
    </article>
  )
}

function Fact({ name, note, children }: { name: string; note?: ReactNode; children: ReactNode }) {
  return (
    <div className="grid gap-0.5 sm:grid-cols-[9.5rem_1fr] sm:gap-x-4">
      <dt className="text-muted-foreground">{name}</dt>
      <dd className="wrap-anywhere">{children}</dd>
      {note && <dd className="text-pretty text-muted-foreground sm:col-start-2">{note}</dd>}
    </div>
  )
}
