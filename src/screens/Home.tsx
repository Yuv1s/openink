import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { CircleHelp, Download, FileText, FileUp, Settings, ShieldCheck, Trash2 } from 'lucide-react'
import { useCommands } from '@/commands'
import { BlobImage } from '@/components/BlobImage'
import { DropZone } from '@/components/DropZone'
import { Nib } from '@/components/Nib'
import { usePasswordPrompt } from '@/components/PasswordDialog'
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
import { Button, buttonVariants } from '@/components/ui/button'
import { Welcome } from '@/components/Welcome'
import { ago } from '@/lib/ago'
import { download } from '@/lib/download'
import { HOME, hasMoved } from '@/lib/home'
import { readable } from '@/lib/outside'
import { saveLeft } from '@/lib/edit/editor'
import { deleteDocument, getDocument, getRequestOf, getSources, isPersisted, isSigned, listDocuments, listLinks, listRequests, StoreError, type ListedDocument, type ListedRequest } from '@/lib/store'
import { cn } from '@/lib/utils'
import { followLinks, inUse, isParted, lastDayOf, stopLinks, whenInFront } from '@/links'
import { explain, forget, handedOver, importFile, letGo, newestOf, OpenError, openTemplate, signedName } from '@/opening'
import { isNew, setNew } from '@/welcome'

/** The signed copy, if it is of the document as it is now and was kept. A list only says whether there is one. */
function signedCopy<Pdf>(document: { revision: number; signed?: { revision: number; pdf?: Pdf } }) {
  return isSigned(document) ? document.signed?.pdf : undefined
}

// Without a signed copy, what there is to download is the file as it came.
async function save(shown: ListedDocument, asked?: ListedRequest) {
  const [document, request] = await Promise.all([getDocument(shown.id), getRequestOf(shown.id)]) // another tab may have changed or deleted it
  if (!document) throw new OpenError('gone')
  const { id, title, baseId } = document
  if (request?.digest !== asked?.digest) throw new OpenError('moved-on')
  if (request) {
    const { pdf, isSigned } = await newestOf(request)
    download(pdf, isSigned ? signedName(title) : `${title} - to sign.pdf`)
    return pdf === request.pdf ? undefined : handedOver(id)
  }
  const copy = signedCopy(document)
  if (!copy !== !signedCopy(shown)) throw new OpenError('moved-on')
  if (copy) return download(copy, signedName(title))
  const sources = await getSources(id)
  const source = sources.find((source) => source.id === baseId) ?? sources[0]
  if (!source) throw new OpenError('gone')
  download(source.bytes, `${title}.pdf`)
}

interface LinkedRequest extends ListedRequest {
  link: ReturnType<typeof inUse>
  /** Somebody signed another copy of it through a link. */
  hasOther: boolean
}

/** How far a request is, in a few words. Only a file that was judged gets a record (D76). */
function progressOf({ people, turns, here, sentAt, link, hasOther }: LinkedRequest) {
  const next = people.at(turns)
  const signed = `${turns} of ${people.length} signed`
  const other = hasOther ? ' · Another copy was signed through the link' : ''
  if (!next) return signed + other
  const over = other || (link === 'ended' ? ' · The link has ended' : link?.state === 'broken' ? ' · The link stopped working' : '')
  return `${here && sentAt ? `Waiting for ${readable(next.name)}` : `${readable(next.name)}'s turn`} · ${signed}${over}`
}

/** S1: open a PDF, or go back to a recent one. */
export function Home() {
  const [all, setDocuments] = useState<ListedDocument[]>([])
  const [templates, documents] = [all.filter(({ template }) => template), all.filter(({ template }) => !template)]
  const [requests, setRequests] = useState<ReadonlyMap<string, LinkedRequest>>(new Map())
  const [atRisk, setAtRisk] = useState(false)
  const [busy, setBusy] = useState(false)
  const [openError, setOpenError] = useState<string>()
  const [recentError, setRecentError] = useState<string>()
  const here = useRef(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const recentHeading = useRef<HTMLHeadingElement>(null)
  const templatesHeading = useRef<HTMLHeadingElement>(null)
  const [welcoming, setWelcoming] = useState(false)
  const { ask, close, dialog } = usePasswordPrompt()
  const welcomed = () => {
    setNew(false)
    setWelcoming(false)
  }
  useCommands(() => [{ name: 'Open a PDF', icon: FileUp, run: () => fileInput.current?.click() }])
  const refresh = async () => {
    const [documents, requests] = await listAll()
    setDocuments(documents)
    setRequests(requests)
  }

  useEffect(() => {
    listAll().then(
      ([documents, requests]) => {
        setDocuments(documents)
        setRequests(requests)
        setWelcoming(!documents.length && isNew())
      },
      (error: unknown) => setOpenError(explain(error)),
    )
    void isPersisted().then((persisted) => setAtRisk(persisted === false))
    here.current = true
    return () => void (here.current = false)
  }, [])

  // What others signed through a link comes in while Home is open.
  const follow = useEffectEvent(async () => {
    try {
      if (await followLinks()) await refresh()
    } catch (error) {
      if (!(error instanceof StoreError && error.reason === 'no-space')) return // it looks again in a while
      setRecentError(`Somebody signed, but OpenInk can't keep it yet. ${explain(error)}`)
      await refresh()
    }
  })
  useEffect(() => whenInFront(() => void follow()), [])

  const open = async (file: File) => {
    welcomed()
    setOpenError(undefined)
    setBusy(true)
    try {
      const id = await importFile(file, ask)
      if (id && here.current) window.location.hash = `#/doc/${id}`
      else if (id) letGo(id) // the person went elsewhere meanwhile: it waits for them in Recent
    } catch (error) {
      setOpenError(explain(error))
    } finally {
      close()
      setBusy(false)
    }
  }

  const start = async (template: ListedDocument) => {
    if (busy) return
    setOpenError(undefined)
    setBusy(true)
    try {
      const id = await openTemplate(template.id)
      if (here.current) window.location.hash = `#/doc/${id}`
    } catch (error) {
      setOpenError(explain(error))
    } finally {
      setBusy(false)
    }
  }

  const tryRecent = async (action: () => Promise<void>) => {
    setRecentError(undefined)
    try {
      await action()
    } catch (error) {
      setRecentError(explain(error))
    }
  }
  const remove = (id: string) =>
    tryRecent(async () => {
      await deleteDocument(id)
      stopLinks().catch(() => {})
      void saveLeft()
      forget(id)
      setDocuments((documents) => documents.filter((document) => document.id !== id))
      // The button that had the focus is gone, and with the last one in its list so is that.
      const [list, heading] = templates.some((template) => template.id === id) ? [templates, templatesHeading] : [documents, recentHeading]
      ;(list.length > 1 ? heading : fileInput).current?.focus()
    })

  // In the first list there is.
  const notes = (
    <>
      {atRisk && (
        <p className="text-sm text-pretty text-muted-foreground">
          This browser may clear these if your device runs low on space.{' '}
          <a href="#/settings/data" className={inlineLink}>
            Back them up
          </a>{' '}
          to keep them.
        </p>
      )}
      {recentError && (
        <p role="alert" className="text-sm text-pretty text-destructive">
          {recentError}
        </p>
      )}
    </>
  )

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-5xl flex-col px-4 sm:px-8">
      <header className="flex h-16 shrink-0 items-center justify-between">
        <h1 className="flex items-center gap-2 text-lg font-semibold">
          <Nib className="size-7 text-primary" />
          OpenInk
        </h1>
        <nav aria-label="OpenInk" className="-mr-2 flex">
          <a href="#/verify" className={buttonVariants({ variant: 'ghost' })}>
            <ShieldCheck className="size-5" strokeWidth={1.5} aria-hidden />
            Verify a PDF
          </a>
          <a href="#/settings" title="Settings" className={cn(buttonVariants({ variant: 'ghost' }), 'pointer-coarse:min-w-11')}>
            <Settings className="size-5" strokeWidth={1.5} aria-hidden />
            <span className="max-sm:sr-only">Settings</span>
          </a>
          <a href="#/help" title="Help" className={cn(buttonVariants({ variant: 'ghost' }), 'pointer-coarse:min-w-11')}>
            <CircleHelp className="size-5" strokeWidth={1.5} aria-hidden />
            <span className="max-sm:sr-only">Help</span>
          </a>
        </nav>
      </header>

      <main className="flex flex-1 flex-col gap-12 pt-2 pb-12 sm:pt-6">
        {hasMoved() && (
          <p className="-mb-6 rounded-lg bg-primary/5 px-4 py-3 text-sm text-pretty dark:bg-primary/10">
            OpenInk has moved to{' '}
            <a href={HOME} className={inlineLink}>
              openinkapp.com
            </a>
            . Your work here doesn't move by itself.{' '}
            <a href="#/settings/data" className={inlineLink}>
              Back it up
            </a>
            , then open Settings at the new address and choose Restore a backup. For links you've already sent for signing, keep checking here.
          </p>
        )}
        <DropZone
          drop="Drop a PDF here"
          tap="Open a PDF"
          busy={busy ? 'Opening…' : undefined}
          release="Drop it to open"
          error={openError}
          inputRef={fileInput}
          onFile={(file) => void open(file)}
        />

        {documents.length > 0 && (
          <section aria-labelledby="recent" className="grid gap-4">
            <h2 id="recent" ref={recentHeading} tabIndex={-1} className="text-sm font-medium outline-none">
              Recent
            </h2>
            {notes}
            <ul className="grid gap-2 sm:grid-cols-2 sm:gap-5 md:grid-cols-3 lg:grid-cols-4">
              {documents.map((document) => (
                <RecentCard
                  key={document.id}
                  document={document}
                  request={requests.get(document.id)}
                  onDownload={() =>
                    void tryRecent(() =>
                      save(document, requests.get(document.id)).catch(async (error: unknown) => {
                        await refresh()
                        throw error
                      }),
                    )
                  }
                  onDelete={() => void remove(document.id)}
                />
              ))}
            </ul>
          </section>
        )}

        {templates.length > 0 && (
          <section aria-labelledby="templates" className="grid gap-4">
            <h2 id="templates" ref={templatesHeading} tabIndex={-1} className="text-sm font-medium outline-none">
              Templates
            </h2>
            {!documents.length && notes}
            <ul className="grid gap-2 sm:grid-cols-2 sm:gap-5 md:grid-cols-3 lg:grid-cols-4">
              {templates.map((template) => (
                <RecentCard key={template.id} document={template} onUse={() => void start(template)} onDelete={() => void remove(template.id)} />
              ))}
            </ul>
          </section>
        )}
      </main>

      <footer className="pb-6 text-center text-sm text-pretty text-muted-foreground">
        <p>OpenInk is a free, open source app to edit and sign PDFs, and to ask others to sign them.</p>
        <div className="flex flex-wrap justify-center gap-x-4">
          <a href="#/settings/about" className={footerLink}>
            Your files stay on this device unless you send them.
          </a>
          <a href="privacy.html" className={footerLink}>
            Privacy
          </a>
        </div>
      </footer>

      <Welcome open={welcoming} onClose={welcomed} onClosed={() => fileInput.current?.focus()} />
      {dialog}
    </div>
  )
}

const inlineLink = 'rounded-xs underline underline-offset-4 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50'
const footerLink = `${inlineLink} pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center`

const listAll = async () => {
  const [documents, requests, all] = await Promise.all([listDocuments(), listRequests(), listLinks()])
  const linked = requests.map((request) => {
    const links = all.filter(({ requestId }) => requestId === request.id)
    return [request.documentId, { ...request, link: inUse(links), hasOther: links.some(isParted) }] as const
  })
  return [documents, new Map(linked)] as const
}

interface RecentCardProps {
  document: ListedDocument
  request?: LinkedRequest
  onDownload?: () => void
  /** For a template, which is copied and not opened. */
  onUse?: () => void
  onDelete: () => void
}

// A row on a phone, a card with a bigger picture from sm up. The link covers it all; the buttons sit above it.
function RecentCard({ document, request, onDownload, onUse, onDelete }: RecentCardProps) {
  const { id, title, thumbnail, updatedAt, signed, people = [] } = document
  const covers = 'block truncate text-sm font-medium outline-none after:absolute after:inset-0'
  const link = typeof request?.link === 'object' && request.link.owner ? request.link : undefined // it stops along with the document
  const what = request ? (request.turns ? 'Download signed copy' : 'Download the PDF to sign') : signedCopy(document) ? 'Download signed copy' : 'Download original'
  return (
    <li className="group relative flex items-center gap-3 overflow-hidden rounded-lg bg-card p-2 ring-1 ring-foreground/8 transition-shadow duration-200 ease-out hover:shadow-[0_16px_40px_-20px_rgb(0_0_0/0.25)] has-[[data-opens]:focus-visible]:ring-3 has-[[data-opens]:focus-visible]:ring-ring/50 sm:flex-col sm:items-stretch sm:gap-0 sm:p-0">
      <div className="h-16 w-14 shrink-0 overflow-hidden rounded-md bg-muted px-1.5 pt-1.5 sm:h-40 sm:w-full sm:rounded-none sm:px-8 sm:pt-6">
        {thumbnail ? (
          <BlobImage blob={thumbnail} alt="" className="w-full rounded-t-xs bg-white shadow-[0_2px_12px_rgb(0_0_0/0.12)]" />
        ) : (
          <FileText className="mx-auto mt-3 size-6 text-muted-foreground sm:mt-8" strokeWidth={1.5} aria-hidden />
        )}
      </div>
      <div className="min-w-0 flex-1 sm:p-3">
        {onUse ? (
          <button type="button" data-opens title={title} className={cn(covers, 'max-w-full cursor-pointer text-left')} onClick={onUse}>
            <span className="sr-only">Use template </span>
            {title}
          </button>
        ) : (
          <a href={`#/doc/${id}`} data-opens title={title} className={covers}>
            {title}
          </a>
        )}
        <p className={cn('mt-0.5 text-xs text-muted-foreground tabular-nums', request ? '[overflow-wrap:anywhere]' : 'truncate')}>
          {onUse ? people.map(({ name }) => readable(name)).join(', ') : request ? progressOf(request) : signed && isSigned(document) ? `Signed · ${ago(signed.createdAt)}` : `Draft · ${ago(updatedAt)}`}
        </p>
      </div>
      <div className="relative flex shrink-0 sm:absolute sm:top-2 sm:right-2 sm:gap-1 sm:transition-opacity sm:duration-150 sm:ease-out sm:pointer-fine:opacity-0 sm:pointer-fine:group-focus-within:opacity-100 sm:pointer-fine:group-hover:opacity-100">
        {onDownload && (
          <Button variant="secondary" size="icon" className="max-sm:bg-transparent sm:shadow-sm" aria-label={`${what}: ${title}`} title={what} onClick={onDownload}>
            <Download className="size-5" strokeWidth={1.5} />
          </Button>
        )}
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="secondary" size="icon" className="max-sm:bg-transparent sm:shadow-sm" aria-label={`Delete ${title}`} title="Delete">
              <Trash2 className="size-5" strokeWidth={1.5} />
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle className="max-w-full wrap-anywhere">Delete "{title}"?</AlertDialogTitle>
              <AlertDialogDescription>
                This removes it from this device{link && ' and stops its link'}. You can't undo this.
                {link && ` If OpenInk can't reach the server now, the link may work until ${lastDayOf(link)}.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={onDelete}>
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </li>
  )
}
