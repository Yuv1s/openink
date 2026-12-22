import { useEffect, useId, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { PickerFooter } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { Editor } from '@/lib/edit/editor'
import { emptyPages, type Item, type ItemType } from '@/lib/edit/items'
import type { Removed, Written } from '@/lib/export'
import type { PageRecord } from '@/lib/store'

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

function download(pdf: Uint8Array, name: string) {
  const url = URL.createObjectURL(new Blob([pdf as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }))
  Object.assign(document.createElement('a'), { href: url, download: name }).click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000) // some browsers read it only after the person says where it goes
}

interface FinishDialogProps {
  open: boolean
  editor: Editor
  pages: readonly PageRecord[]
  title: string
  /** It took a password to open. */
  locked: boolean
  finish: (signal: AbortSignal) => Promise<Written>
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
        <Finish {...rest} onClose={onClose} />
      </DialogContent>
    </Dialog>
  )
}

function Finish({ editor, pages, title, locked, finish, onClose }: Omit<FinishDialogProps, 'open' | 'onClosed'>) {
  const { items, saved, problem } = useStore(editor.state)
  const [state, setState] = useState<'ready' | 'working' | 'failed' | Written>('ready')
  const working = useRef<AbortController>(undefined)
  const done = useRef<HTMLButtonElement>(null)
  const ready = useId()
  const name = `${title} - signed.pdf`
  useEffect(() => () => working.current?.abort(), []) // closing it calls it off
  useEffect(() => {
    if (typeof state === 'object') done.current?.focus()
  }, [state])

  const start = async () => {
    const { signal } = (working.current = new AbortController())
    setState('working')
    try {
      const written = await finish(signal)
      if (signal.aborted) return
      download(written.pdf, name)
      setState(written)
    } catch {
      if (!signal.aborted) setState('failed')
    }
  }

  if (typeof state === 'object') {
    return (
      <>
        <DialogHeader id={ready}>
          <DialogTitle>Your signed PDF is ready</DialogTitle>
          <DialogDescription className="text-pretty [overflow-wrap:anywhere]">“{name}” is in your downloads.</DialogDescription>
        </DialogHeader>
        {state.removed.length > 0 && (
          <p className="text-pretty">The copy leaves out {list(state.removed.map((what) => LEFT_OUT[what]))}.</p>
        )}
        <PickerFooter>
          <Button variant="outline" onClick={() => download(state.pdf, name)}>
            Download again
          </Button>
          <Button ref={done} aria-describedby={ready} onClick={onClose}>
            Done
          </Button>
        </PickerFooter>
      </>
    )
  }

  const empty = emptyPages(items, pages)
  return (
    <>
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
          {locked && <p>This PDF has a password. The signed copy won't have one.</p>}
          <p className="text-muted-foreground">By finishing, you agree this is your legal electronic signature.</p>
        </div>
      )}
      <p role="status" className="text-pretty empty:absolute">
        {state === 'working' && <span className="sr-only">Making your PDF…</span>}
        {state === 'failed' && "OpenInk couldn't make the signed copy. Your document is still here and unchanged. Try again."}
        {!saved && problem ? "Your last changes aren't saved yet. Close this and choose Try again to save them." : ''}
      </p>
      <PickerFooter>
        <Button variant="outline" onClick={onClose}>
          {items.length ? 'Cancel' : 'Close'}
        </Button>
        {items.length > 0 && (
          <Button aria-disabled={state === 'working' || !saved} onClick={() => state !== 'working' && saved && start()}>
            {state === 'working' ? 'Making your PDF…' : 'Finish and download'}
          </Button>
        )}
      </PickerFooter>
    </>
  )
}
