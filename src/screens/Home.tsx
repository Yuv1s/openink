import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { Download, FileText, FileUp, Trash2 } from 'lucide-react'
import { BlobImage } from '@/components/BlobImage'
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
import { ago } from '@/lib/ago'
import { download } from '@/lib/download'
import { saveLeft } from '@/lib/edit/editor'
import { deleteDocument, getDocument, getSources, isPersisted, isSigned, listDocuments, type DocumentRecord } from '@/lib/store'
import { cn } from '@/lib/utils'
import { explain, forget, hasFiles, importFile, OpenError, signedName } from '@/opening'

/** The signed copy, if it is of the document as it is now and was kept. */
const signedCopy = (document: DocumentRecord) => (isSigned(document) ? document.signed?.pdf : undefined)

// Without a signed copy, what there is to download is the file as it came.
async function save(shown: DocumentRecord) {
  const document = await getDocument(shown.id) // another tab may have changed or deleted it
  if (!document) throw new OpenError('gone')
  const { id, title } = document
  const copy = signedCopy(document)
  if (!copy !== !signedCopy(shown)) throw new OpenError('moved-on')
  if (copy) return download(copy, signedName(title))
  const [source] = await getSources(id)
  if (!source) throw new OpenError('gone')
  download(source.bytes, `${title}.pdf`)
}

/** S1: open a PDF, or go back to a recent one. */
export function Home() {
  const [documents, setDocuments] = useState<DocumentRecord[]>([])
  const [atRisk, setAtRisk] = useState(false)
  const [busy, setBusy] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [openError, setOpenError] = useState<string>()
  const [recentError, setRecentError] = useState<string>()
  const here = useRef(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const recentHeading = useRef<HTMLHeadingElement>(null)
  const { ask, close, dialog } = usePasswordPrompt()

  useEffect(() => {
    listDocuments().then(setDocuments, (error: unknown) => setOpenError(explain(error)))
    void isPersisted().then((persisted) => setAtRisk(persisted === false))
    here.current = true
    return () => void (here.current = false)
  }, [])

  const open = async (file?: File) => {
    if (!file || busy) return
    setOpenError(undefined)
    setBusy(true)
    try {
      const id = await importFile(file, ask)
      if (id && here.current) window.location.hash = `#/doc/${id}`
      else if (id) forget(id) // the person went elsewhere meanwhile: it waits for them in Recent
    } catch (error) {
      setOpenError(explain(error))
    } finally {
      close()
      setBusy(false)
    }
  }

  // A PDF dropped or pasted anywhere in the window opens.
  const onDrag = useEffectEvent((event: DragEvent) => {
    if (!hasFiles(event)) return
    event.preventDefault() // or the browser opens the file itself
    setDragging(event.type === 'dragover')
    if (event.type === 'drop') void open(event.dataTransfer?.files[0])
  })
  const onDragLeave = useEffectEvent((event: DragEvent) => {
    if (!event.relatedTarget) setDragging(false) // it left the window, not just one element for another
  })
  const onPaste = useEffectEvent((event: ClipboardEvent) => void open(event.clipboardData?.files[0]))
  useEffect(() => {
    const events = new AbortController()
    const { signal } = events
    window.addEventListener('dragover', (event) => onDrag(event), { signal })
    window.addEventListener('drop', (event) => onDrag(event), { signal })
    window.addEventListener('dragleave', (event) => onDragLeave(event), { signal })
    window.addEventListener('paste', (event) => onPaste(event), { signal })
    return () => events.abort()
  }, [])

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
      void saveLeft()
      forget(id)
      setDocuments((documents) => documents.filter((document) => document.id !== id))
      // The button that had the focus is gone, and with the last document so is Recent.
      ;(documents.length > 1 ? recentHeading : fileInput).current?.focus()
    })

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-5xl flex-col px-4 sm:px-8">
      <header className="flex h-16 shrink-0 items-center">
        <h1 className="text-lg font-semibold">OpenInk</h1>
      </header>

      <main className="flex flex-1 flex-col gap-12 pt-2 pb-12 sm:pt-6">
        <div className="grid gap-3">
          <label
            aria-busy={busy}
            className="flex min-h-80 cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed border-foreground/20 bg-card px-6 py-12 text-center shadow-[0_24px_64px_-32px_rgb(0_0_0/0.12)] transition-[border-color,box-shadow] duration-200 ease-out hover:border-primary/50 has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/50 aria-busy:pointer-events-none sm:min-h-96"
          >
            <span className="grid size-14 place-items-center rounded-lg bg-primary/8 text-primary dark:bg-primary/15">
              <FileUp className="size-6" strokeWidth={1.5} aria-hidden />
            </span>
            <span className="mt-6 text-2xl font-semibold text-balance pointer-coarse:hidden">Drop a PDF here</span>
            <span className="mt-6 hidden text-2xl font-semibold text-balance pointer-coarse:block">Open a PDF</span>
            <span className={cn(buttonVariants({ size: 'lg' }), 'mt-6')}>
              {busy ? 'Opening…' : 'Choose a file'}
            </span>
            <span className="mt-4 text-sm text-muted-foreground pointer-coarse:hidden">or paste one</span>
            <input
              ref={fileInput}
              type="file"
              accept="application/pdf,.pdf"
              className="sr-only"
              onChange={({ target }) => {
                const file = target.files?.[0]
                target.value = '' // so choosing the same file again counts as a change
                void open(file)
              }}
            />
          </label>
          <p role="status" className="sr-only">
            {busy && 'Opening…'}
          </p>
          {openError && (
            <p role="alert" className="text-center text-sm text-pretty text-destructive">
              {openError}
            </p>
          )}
        </div>

        {documents.length > 0 && (
          <section aria-labelledby="recent" className="grid gap-4">
            <h2 id="recent" ref={recentHeading} tabIndex={-1} className="text-sm font-medium outline-none">
              Recent
            </h2>
            {atRisk && (
              <p className="text-sm text-pretty text-muted-foreground">
                This browser may clear these if your device runs low on space. Download anything you need to keep.
              </p>
            )}
            {recentError && (
              <p role="alert" className="text-sm text-pretty text-destructive">
                {recentError}
              </p>
            )}
            <ul className="grid gap-2 sm:grid-cols-2 sm:gap-5 md:grid-cols-3 lg:grid-cols-4">
              {documents.map((document) => (
                <RecentCard
                  key={document.id}
                  document={document}
                  onDownload={() =>
                    void tryRecent(() =>
                      save(document).catch(async (error: unknown) => {
                        setDocuments(await listDocuments())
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
      </main>

      <footer className="pb-6 text-center text-sm text-muted-foreground">Your files never leave this device.</footer>

      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-50 animate-in bg-background/80 p-4 backdrop-blur-sm duration-150 ease-out fade-in-0">
          <div className="grid h-full place-items-center rounded-lg border-2 border-dashed border-primary text-2xl font-semibold text-primary">
            Drop it to open
          </div>
        </div>
      )}
      {dialog}
    </div>
  )
}

interface RecentCardProps {
  document: DocumentRecord
  onDownload: () => void
  onDelete: () => void
}

// A row on a phone, a card with a bigger picture from sm up. The link covers it all; the buttons sit above it.
function RecentCard({ document, onDownload, onDelete }: RecentCardProps) {
  const { id, title, thumbnail, updatedAt, signed } = document
  const what = signedCopy(document) ? 'Download signed copy' : 'Download original'
  return (
    <li className="group relative flex items-center gap-3 overflow-hidden rounded-lg bg-card p-2 ring-1 ring-foreground/8 transition-shadow duration-200 ease-out hover:shadow-[0_16px_40px_-20px_rgb(0_0_0/0.25)] has-[a:focus-visible]:ring-3 has-[a:focus-visible]:ring-ring/50 sm:flex-col sm:items-stretch sm:gap-0 sm:p-0">
      <div className="h-16 w-14 shrink-0 overflow-hidden rounded-md bg-muted px-1.5 pt-1.5 sm:h-40 sm:w-full sm:rounded-none sm:px-8 sm:pt-6">
        {thumbnail ? (
          <BlobImage blob={thumbnail} alt="" className="w-full rounded-t-xs bg-white shadow-[0_2px_12px_rgb(0_0_0/0.12)]" />
        ) : (
          <FileText className="mx-auto mt-3 size-6 text-muted-foreground sm:mt-8" strokeWidth={1.5} aria-hidden />
        )}
      </div>
      <div className="min-w-0 flex-1 sm:p-3">
        <a href={`#/doc/${id}`} title={title} className="block truncate text-sm font-medium outline-none after:absolute after:inset-0">
          {title}
        </a>
        <p className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">
          {signed && isSigned(document) ? `Signed · ${ago(signed.createdAt)}` : `Draft · ${ago(updatedAt)}`}
        </p>
      </div>
      <div className="relative flex shrink-0 sm:absolute sm:top-2 sm:right-2 sm:gap-1 sm:transition-opacity sm:duration-150 sm:ease-out sm:pointer-fine:opacity-0 sm:pointer-fine:group-focus-within:opacity-100 sm:pointer-fine:group-hover:opacity-100">
        <Button variant="secondary" size="icon" className="max-sm:bg-transparent sm:shadow-sm" aria-label={`${what}: ${title}`} title={what} onClick={onDownload}>
          <Download className="size-5" strokeWidth={1.5} />
        </Button>
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="secondary" size="icon" className="max-sm:bg-transparent sm:shadow-sm" aria-label={`Delete ${title}`} title="Delete">
              <Trash2 className="size-5" strokeWidth={1.5} />
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle className="max-w-full wrap-anywhere">Delete "{title}"?</AlertDialogTitle>
              <AlertDialogDescription>This removes it from this device. You can't undo this.</AlertDialogDescription>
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
