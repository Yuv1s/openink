import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ArchiveRestore, ArrowLeft, Download, FileKey, Plus, Trash2 } from 'lucide-react'
import { day, hasEnded } from '@/certificate'
import { MOD } from '@/commands'
import { BackUpDialog, RestoreDialog } from '@/components/BackupDialog'
import { CertificateDialog } from '@/components/CertificateDialog'
import { Choice, Field, Tick } from '@/components/Field'
import { SignatureList } from '@/components/SavedSignatures'
import { InkRow, SignatureDialog, type Picking } from '@/components/SignatureDialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import type { SignatureKind } from '@/lib/edit/items'
import { DATE_FORMATS, formatsFor, today } from '@/lib/edit/text'
import { initialsOf, INKS } from '@/lib/ink'
import { hasLinks } from '@/lib/link/courier'
import { readable } from '@/lib/outside'
import {
  deleteEverything,
  getCertificate,
  getProfile,
  listDocuments,
  listRequests,
  listSignatures,
  markStopping,
  MOST_SAVED,
  StoreError,
  updateProfile,
  type CertificateRecord,
  type Profile,
  type SignatureRecord,
} from '@/lib/store'
import { lastDayOf, stopLinks } from '@/links'
import { explain } from '@/opening'
import { setNew } from '@/welcome'

const SOURCE = 'https://github.com/Yuv1s/openink'

const megabytes = (bytes: number) =>
  new Intl.NumberFormat('en', { style: 'unit', unit: 'megabyte', maximumFractionDigits: bytes < 10_000_000 ? 1 : 0 }).format(bytes / 1_000_000)

async function readAll() {
  const [profile, signature, initials, certificate, documents, estimate] = await Promise.all([
    getProfile(),
    listSignatures('signature'),
    listSignatures('initials'),
    getCertificate(),
    listDocuments(),
    navigator.storage?.estimate?.().catch(() => undefined),
  ])
  return { profile: profile ?? {}, saved: { signature, initials }, certificate, documents: documents.length, used: estimate?.usage }
}

type Kept = Awaited<ReturnType<typeof readAll>>

/** S6: who the person is, what they sign with, how things start, and what is kept on this device. */
export function Settings({ at }: { /** The section to start at. */ at?: string }) {
  const [kept, setKept] = useState<Kept>()
  const [error, setError] = useState<string>()
  const read = useCallback(
    () =>
      readAll().then(
        (now) => {
          setKept(now)
          setError(undefined)
        },
        (error: unknown) => setError(explain(error)),
      ),
    [],
  )
  useEffect(() => void read(), [read])
  useEffect(() => {
    document.title = 'Settings · OpenInk'
    return () => void (document.title = 'OpenInk')
  }, [])
  const ready = !!kept || !!error
  useEffect(() => {
    const heading = at && ready && document.getElementById(at)
    if (!heading) return
    heading.scrollIntoView()
    heading.focus({ preventScroll: true })
  }, [at, ready])

  const change = (changed: Partial<Kept>) => setKept((now) => now && { ...now, ...changed })
  const profile = kept?.profile
  const keep = async (changed: Profile) => {
    const show = (changed: Profile) => setKept((now) => now && { ...now, profile: { ...now.profile, ...changed } })
    show(changed) // at once, so a box is ticked as it is pressed
    try {
      await updateProfile(changed)
    } catch (error) {
      show(Object.fromEntries(Object.keys(changed).map((field) => [field, profile?.[field as keyof Profile]])))
      throw error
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
        <h1 className="text-lg font-semibold">Settings</h1>
      </header>
      <main className="grid flex-1 content-start gap-10 pt-2 pb-12 text-sm sm:pt-6">
        {error && (
          <div className="grid justify-items-start gap-4">
            <p role="alert" className="text-pretty">
              {error}
            </p>
            <Button variant="outline" onClick={() => void read()}>
              Try again
            </Button>
          </div>
        )}
        {kept && (
          <>
            <AboutYou profile={kept.profile} keep={keep} />
            {(['signature', 'initials'] as const).map((kind) => (
              <Signatures key={kind} kind={kind} saved={kept.saved[kind]} profile={kept.profile} onChanged={(saved) => change({ saved: { ...kept.saved, [kind]: saved } })} />
            ))}
            <Certificate certificate={kept.certificate} profile={kept.profile} onChanged={(certificate) => change({ certificate })} />
            <Defaults profile={kept.profile} keep={keep} />
            <Data {...kept} />
          </>
        )}
        {ready && <About />}
      </main>
    </div>
  )
}

interface SectionProps {
  id: string
  title: string
  /** What a change came to: it was saved, or why not. */
  said?: Said
  children: ReactNode
}

function Section({ id, title, said, children }: SectionProps) {
  return (
    <section aria-labelledby={id} className="grid min-w-0 gap-3">
      <div className="flex items-baseline justify-between gap-4">
        <h2 id={id} tabIndex={-1} className="scroll-mt-6 text-base font-semibold outline-none">
          {title}
        </h2>
        <p role="status" className="text-muted-foreground">
          {said?.saved && (said.saved === true ? 'Saved' : said.saved)}
        </p>
      </div>
      <div className="grid min-w-0 gap-5 rounded-lg bg-card p-5 ring-1 ring-foreground/8 max-sm:p-4">
        {said?.problem && (
          <p role="alert" className="text-pretty text-destructive">
            {said.problem}
          </p>
        )}
        {children}
      </div>
    </section>
  )
}

interface Said {
  /** Or other words for it. */
  saved?: boolean | string
  problem?: string
}

type Keep = (change: Profile) => Promise<void>

/** Keeps a change, and says so or why not. */
function useKeeping(keep: Keep) {
  const [said, setSaid] = useState<Said>({})
  const save = async (change: Profile) => {
    setSaid({}) // so it is said again
    try {
      await keep(change)
      setSaid({ saved: true })
    } catch (error) {
      setSaid({ problem: explain(error) })
    }
  }
  return [said, save] as const
}

const ABOUT_YOU = [
  ['name', 'Full name', 'name'],
  ['initials', 'Initials', 'off'],
  ['email', 'Email', 'email'],
  ['company', 'Company', 'organization'],
  ['title', 'Job title', 'organization-title'],
] as const

function AboutYou({ profile, keep }: { profile: Profile; keep: Keep }) {
  const [said, save] = useKeeping(keep)
  const [typed, setTyped] = useState<Profile>({})
  const done = () => {
    const change = Object.fromEntries(Object.entries(typed).flatMap(([field, text]) => ((text as string).trim() === (profile[field as keyof Profile] ?? '') ? [] : [[field, (text as string).trim()]])))
    if (Object.keys(change).length) void save(change)
  }
  // Going back while a field is still in use leaves it too, but doesn't say so.
  const leaving = useRef(done)
  useEffect(() => void (leaving.current = done))
  useEffect(() => () => leaving.current(), [])
  return (
    <Section id="profile" title="Profile" said={said}>
      <p className="text-pretty text-muted-foreground">OpenInk fills these in for you when you place them on a page.</p>
      <div className="grid gap-4 sm:grid-cols-2">
        {ABOUT_YOU.map(([field, label, autoComplete]) => {
          const value = typed[field] ?? profile[field] ?? ''
          return (
            <Field
              key={field}
              {...{ label, value, autoComplete }}
              type={field === 'email' ? 'email' : 'text'}
              maxLength={field === 'initials' ? 10 : 80}
              placeholder={field === 'initials' ? initialsOf(typed.name ?? profile.name ?? '') : undefined}
              onValue={(text) => setTyped((now) => ({ ...now, [field]: text }))}
              onBlur={done}
              onKeyDown={(event) => event.key === 'Enter' && !event.nativeEvent.isComposing && done()}
            />
          )
        })}
      </div>
    </Section>
  )
}

interface SignaturesProps {
  kind: SignatureKind
  saved: SignatureRecord[]
  profile: Profile
  onChanged: (saved: SignatureRecord[]) => void
}

function Signatures({ kind, saved, profile, onChanged }: SignaturesProps) {
  const initials = kind === 'initials'
  const [open, setOpen] = useState(false)
  const [picking, setPicking] = useState<Picking>()
  const [said, setSaid] = useState<Said>({})
  const button = useRef<HTMLButtonElement>(null)
  const close = () => setOpen(false)
  const start = () => {
    setSaid({})
    setPicking({ id: crypto.randomUUID(), kind, saved, name: profile.name ?? '', initials: profile.initials, ink: profile.ink, askName: false, keeps: true })
    setOpen(true)
  }
  const made = () => {
    close()
    listSignatures(kind).then(
      (now) => {
        onChanged(now)
        setSaid({ saved: true })
      },
      (error: unknown) => setSaid({ problem: explain(error) }),
    )
  }
  const full = saved.length >= MOST_SAVED
  return (
    <Section id={kind} title={initials ? 'My initials' : 'My signatures'} said={said}>
      {saved.length > 0 ? (
        <SignatureList {...{ kind, saved, onChanged }} />
      ) : (
        <p className="text-pretty text-muted-foreground">
          {initials ? "You haven't saved any initials yet." : "You haven't saved a signature yet."} OpenInk places your default with one click.
        </p>
      )}
      {full ? (
        <p className="text-pretty text-muted-foreground">
          {MOST_SAVED} is the most OpenInk keeps. Delete one to add another.
        </p>
      ) : (
        <Button ref={button} variant="outline" className="justify-self-start" onClick={start}>
          <Plus className="size-5" strokeWidth={1.5} aria-hidden />
          {initials ? 'New initials' : 'New signature'}
        </Button>
      )}
      <SignatureDialog
        {...{ open, picking }}
        onName={() => {}}
        onCancel={close}
        onSkip={close}
        onUse={made}
        onClosed={() => (button.current ?? document.getElementById(kind))?.focus()}
      />
    </Section>
  )
}

interface CertificateProps {
  certificate?: CertificateRecord
  profile: Profile
  onChanged: (certificate?: CertificateRecord) => void
}

function Certificate({ certificate, profile, onChanged }: CertificateProps) {
  const [open, setOpen] = useState(false)
  const [way, setWay] = useState<'import' | 'make'>('import')
  const [backingUp, setBackingUp] = useState(false)
  const [said, setSaid] = useState<Said>({})
  const buttons = { import: useRef<HTMLButtonElement>(null), make: useRef<HTMLButtonElement>(null), backUp: useRef<HTMLButtonElement>(null) }
  const start = (way: 'import' | 'make') => {
    setSaid({})
    setWay(way)
    setOpen(true)
  }
  const close = () => {
    setOpen(false)
    getCertificate().then(onChanged, () => {}) // another tab may have changed it
  }
  const ended = certificate && hasEnded(certificate)
  return (
    <Section id="certificate" title="Certificate" said={said}>
      <p className="text-pretty text-muted-foreground">
        {certificate
          ? 'OpenInk can seal your signed PDFs with it, so other apps can tell if a file was changed after you signed it.'
          : 'It can seal your signed PDFs, so other apps can tell if a file was changed after you signed it. OpenInk makes one for you the first time you finish a document.'}
      </p>
      {certificate && (
        <dl className="grid gap-4 sm:grid-cols-2 [&_dd]:wrap-anywhere [&_dt]:text-muted-foreground">
          <div>
            <dt>Name</dt>
            <dd>
              <bdi>{certificate.name || 'Not given'}</bdi>
            </dd>
          </div>
          <div>
            <dt>Email</dt>
            <dd>
              <bdi>{certificate.email || 'Not given'}</bdi>
            </dd>
          </div>
          <div>
            <dt>Issued by</dt>
            <dd>{certificate.kind === 'self' ? 'You, on this device' : <bdi>{certificate.issuer ?? 'Not given'}</bdi>}</dd>
          </div>
          {certificate.kind === 'imported' && (
            <div>
              <dt>{ended ? 'Ended on' : 'Ends on'}</dt>
              <dd className={ended ? 'text-destructive' : undefined}>
                {day(certificate.validTo)}
                {ended && ". It can't seal new PDFs."}
              </dd>
            </div>
          )}
          <div className="sm:col-span-2">
            <dt>Fingerprint (SHA-256)</dt>
            <dd className="tabular-nums">{certificate.fingerprint.toUpperCase().match(/.{4}/g)?.join(' ')}</dd>
          </div>
        </dl>
      )}
      <div className="flex flex-wrap gap-2">
        <Button ref={buttons.import} variant="outline" onClick={() => start('import')}>
          <FileKey className="size-5" strokeWidth={1.5} aria-hidden />
          Import a certificate
        </Button>
        <Button ref={buttons.make} variant="outline" onClick={() => start('make')}>
          <Plus className="size-5" strokeWidth={1.5} aria-hidden />
          {certificate ? 'Make a new one' : 'Make one now'}
        </Button>
        {certificate && (
          <Button
            ref={buttons.backUp}
            variant="outline"
            onClick={() => {
              setSaid({})
              setBackingUp(true)
            }}
          >
            <Download className="size-5" strokeWidth={1.5} aria-hidden />
            Back up my certificate
          </Button>
        )}
      </div>
      <CertificateDialog
        {...{ open, way }}
        was={certificate}
        person={{ name: profile.name ?? '', email: profile.email ?? '' }}
        onDone={(certificate) => {
          setOpen(false)
          onChanged(certificate)
          setSaid({ saved: true })
        }}
        onClose={close}
        onClosed={() => buttons[way].current?.focus()}
      />
      <BackUpDialog
        open={backingUp}
        certificate={certificate}
        onDone={() => {
          setBackingUp(false)
          setSaid({ saved: 'Backup made' })
        }}
        onClose={() => setBackingUp(false)}
        onClosed={() => buttons.backUp.current?.focus()}
      />
    </Section>
  )
}

function Defaults({ profile, keep }: { profile: Profile; keep: Keep }) {
  const [said, save] = useKeeping(keep)
  return (
    <Section id="defaults" title="Defaults" said={said}>
      <p className="text-pretty text-muted-foreground">What new items start with. What you've already placed doesn't change.</p>
      <div className="grid items-start gap-4 sm:grid-cols-2">
        <Choice label="Date format" value={profile.dateFormat ?? DATE_FORMATS[0]} options={formatsFor(today())} onChoose={(dateFormat) => void save({ dateFormat })} />
        <div className="grid gap-2.5 pointer-coarse:gap-2">
          <p aria-hidden className="font-medium">
            Ink
          </p>
          <div className="-ml-2">
            <InkRow ink={profile.ink ?? INKS[0].color} onInk={(ink) => void save({ ink })} />
          </div>
        </div>
      </div>
      <Tick label="Name, date and ID under signatures" checked={profile.idLine ?? true} onChecked={(idLine) => void save({ idLine })}>
        The date and ID are filled in when you finish.
      </Tick>
      <Tick label="Line things up as you drag" checked={profile.snap ?? true} onChecked={(snap) => void save({ snap })}>
        Items snap to the page, its text and each other. Hold Alt to move one freely.
      </Tick>
      <Tick label="Flatten when you finish" checked={profile.flatten ?? true} onChecked={(flatten) => void save({ flatten })}>
        What you placed becomes part of the page.
      </Tick>
    </Section>
  )
}

function Data({ documents, used, certificate }: Kept) {
  const [said, setSaid] = useState<Said>({})
  const [open, setOpen] = useState<'backUp' | 'restore'>()
  const [unstopped, setUnstopped] = useState<{ address: string; title?: string; until: string }[]>([])
  const [asking, setAsking] = useState(false) // whether to delete everything with those links still there
  const buttons = { backUp: useRef<HTMLButtonElement>(null), restore: useRef<HTMLButtonElement>(null) }
  const start = (which: 'backUp' | 'restore') => {
    setSaid({})
    setOpen(which)
  }
  const close = () => setOpen(undefined)
  // What this page still holds in memory goes too.
  const startOver = () => {
    window.location.hash = '#/'
    window.location.reload()
  }
  // Links are stopped first, as nothing can stop them once their records are gone.
  const clear = async (known?: string[]) => {
    setSaid({ saved: 'Deleting…' })
    try {
      if (!known) {
        await markStopping()
        const left = await stopLinks()
        if (left.length) {
          const [requests, documents] = await Promise.all([listRequests(), listDocuments()])
          const titleOf = (requestId: string) => documents.find(({ id }) => id === requests.find(({ id }) => id === requestId)?.documentId)?.title
          setUnstopped(left.map((link) => ({ address: link.address, title: titleOf(link.requestId), until: lastDayOf(link) })))
          setAsking(true)
          return setSaid({})
        }
      }
      await deleteEverything(known)
      setNew(true)
    } catch (error) {
      const isNewLink = error instanceof StoreError && error.reason === 'changed'
      return setSaid({ problem: isNewLink ? 'Another tab made a link just now, so nothing was deleted. Try again.' : explain(error) })
    }
    startOver()
  }
  return (
    <Section id="data" title="Data" said={said}>
      <p className="text-pretty text-muted-foreground">
        {documents === 0 ? 'No documents are' : documents === 1 ? '1 document is' : `${documents} documents are`} kept on this device.
        {used !== undefined && ` OpenInk takes up about ${megabytes(used)}, the app itself included.`}
      </p>
      <p className="text-pretty text-muted-foreground">A backup is one file with everything you keep here. Only your passphrase opens it. Use it to move to another device, or in case you lose this one.</p>
      <div className="flex flex-wrap gap-2">
        <Button ref={buttons.backUp} variant="outline" onClick={() => start('backUp')}>
          <Download className="size-5" strokeWidth={1.5} aria-hidden />
          Back up everything
        </Button>
        <Button ref={buttons.restore} variant="outline" onClick={() => start('restore')}>
          <ArchiveRestore className="size-5" strokeWidth={1.5} aria-hidden />
          Restore a backup
        </Button>
      </div>
      <BackUpDialog
        open={open === 'backUp'}
        onDone={() => {
          close()
          setSaid({ saved: 'Backup made' })
        }}
        onClose={close}
        onClosed={() => buttons.backUp.current?.focus()}
      />
      <RestoreDialog open={open === 'restore'} documents={documents} onDone={startOver} onClose={close} onClosed={() => buttons.restore.current?.focus()} />
      <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button variant="outline" className="justify-self-start">
            <Trash2 className="size-5" strokeWidth={1.5} aria-hidden />
            Delete everything
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete everything on this device?</AlertDialogTitle>
            <AlertDialogDescription>
              This deletes your documents and their signed copies, your signatures and initials, your profile and settings
              {certificate ? ', and your certificate' : ''}. {hasLinks && 'Links you made for signing stop working. '}Make a backup first if you may want them again. You can't undo this.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void clear()}>
              Delete everything
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Some links couldn't be stopped</AlertDialogTitle>
            <AlertDialogDescription>
              OpenInk couldn't reach the server that carries them, so nothing is deleted yet. If you cancel, OpenInk stops these links as soon as it can, and a signature that is only in them is lost. If you delete everything now, nobody can stop them any more, and each may work until its last day.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ul aria-label="Links that couldn't be stopped" tabIndex={0} className="max-h-28 list-disc overflow-y-auto rounded-sm pl-5 outline-none [overflow-wrap:anywhere] focus-visible:ring-3 focus-visible:ring-ring/50">
            {unstopped.map(({ address, title, until }) => (
              <li key={address}>
                {title === undefined ? 'A document you deleted' : readable(title)}, until {until}
              </li>
            ))}
          </ul>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void clear(unstopped.map(({ address }) => address))}>
              Delete anyway
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  )
}

function About() {
  const link = 'rounded-xs underline underline-offset-4 outline-none hover:text-foreground/70 focus-visible:ring-3 focus-visible:ring-ring/50'
  return (
    <Section id="about" title="About">
      <div className="grid gap-4 text-pretty">
        <p>
          <strong className="font-medium">Your files stay on this device unless you send them.</strong> OpenInk opens, edits and signs them in your browser
          {hasLinks ? ". A link for signing puts a locked copy on a server that can't open it." : ', and has no server to send them to.'}{' '}
          <a className={link} href={`${SOURCE}/blob/main/docs/local-proof.md`} target="_blank" rel="noreferrer">
            {hasLinks ? 'See how signing without a link was checked' : 'See how that was checked'}
          </a>
          , or read the{' '}
          <a className={link} href="privacy.html">
            privacy page
          </a>
          .
        </p>
        <p>Anyone who can use this browser profile can open what's kept here and sign with a certificate OpenInk made. Use it only on a device you trust.</p>
        <p className="pointer-coarse:hidden">Press {MOD}K on any screen to find a tool by its name.</p>
        <p>OpenInk keeps working offline after your first visit, and most browsers can install it as an app.</p>
        <p>
          You can also run your own copy. Build it from the source code and put the finished folder on any web server that uses HTTPS.
        </p>
        <p>
          Nothing in OpenInk is legal advice. Whether an electronic signature holds depends on the document, the place and how it was signed. For something important, ask a qualified
          person.
        </p>
        <p className="text-muted-foreground">
          Version {import.meta.env.VITE_VERSION} ·{' '}
          <a className={link} href={SOURCE} target="_blank" rel="noreferrer">
            Source code
          </a>{' '}
          ·{' '}
          <a className={link} href="#/help">
            Help
          </a>{' '}
          ·{' '}
          <a className={link} href={`${SOURCE}/blob/main/LICENSE`} target="_blank" rel="noreferrer">
            MIT license
          </a>
        </p>
      </div>
    </Section>
  )
}
