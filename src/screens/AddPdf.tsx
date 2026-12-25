import { useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { Editor } from '@/lib/edit/editor'
import { addPages } from '@/lib/edit/pages'
import { readable } from '@/lib/outside'
import type { PageRecord } from '@/lib/store'
import { explain, readAdded, type Added, type AskPassword } from '@/opening'

const LOSES: Record<Added['loses'][number], string> = {
  bookmarks: 'Its bookmarks are left out.',
  files: 'The files attached to it are left out.',
  fields: 'What is filled in on its form becomes part of the page.',
}
const pagesIn = (count: number) => (count === 1 ? '1 page' : `${count.toLocaleString('en')} pages`)

export interface AddPdfProps {
  documentId: string
  editor: Editor
  pages: readonly PageRecord[]
  /** The page (1-based) in view. */
  current: number
  canEdit: boolean
  ask: AskPassword
  /** Closes what `ask` opened. */
  onAsked: () => void
  /** Is told what was done, to say it. */
  onDone: (said: string) => void
}

/** Adds the pages of another PDF, at the end or after the page in view. */
export function AddPdf({ documentId, editor, pages, current, canEdit, ask, onAsked, onDone }: AddPdfProps) {
  const input = useRef<HTMLInputElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const [busy, setBusy] = useState(false)
  // What it shows stays while it closes.
  const [open, setOpen] = useState(false)
  const [asked, setAsked] = useState<Added | { failed: string }>()

  /** Adds it after a page, or at the end as the pages are by then. */
  const add = async ({ file }: Added, after?: string) => {
    setOpen(false)
    setBusy(true)
    const before = editor.state.getState().problem
    const done = await editor.arrange(addPages(file, after), file)
    onAsked()
    setBusy(false)
    const { pages, problem } = editor.state.getState()
    if (done) return onDone(`${pagesIn(file.pageCount)} added after page ${pages.findIndex((page) => 'sourceId' in page && page.sourceId === file.id)}.`)
    if (problem !== before) return // the new one is on the screen
    setAsked({ failed: 'The document was changing at that moment. Add the PDF again.' })
    setOpen(true)
  }

  const read = async (chosen: File) => {
    onDone('')
    setBusy(true)
    try {
      const added = await readAdded(documentId, chosen, editor, ask)
      if (!added) return
      if (current === pages.length && !added.loses.length) return await add(added)
      setAsked(added)
      setOpen(true)
    } catch (error) {
      setAsked({ failed: explain(error) })
      setOpen(true)
    } finally {
      onAsked()
      setBusy(false)
    }
  }

  return (
    <>
      <Button ref={button} variant="ghost" aria-disabled={busy || !canEdit} onClick={() => !busy && canEdit && input.current?.click()}>
        <Plus className="size-5" strokeWidth={1.5} aria-hidden />
        {busy ? 'Adding…' : 'Add PDF'}
      </Button>
      <input
        ref={input}
        type="file"
        accept="application/pdf,.pdf"
        aria-label="PDF to add"
        hidden
        onChange={({ target }) => {
          const [chosen] = target.files ?? []
          target.value = '' // so the same one can be chosen again
          if (chosen) void read(chosen)
        }}
      />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent showCloseButton={false} onCloseAutoFocus={(event) => (event.preventDefault(), button.current?.focus())}>
          {asked && 'failed' in asked && (
            <>
              <DialogHeader>
                <DialogTitle>That PDF wasn't added</DialogTitle>
                <DialogDescription className="text-pretty">{asked.failed}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button onClick={() => setOpen(false)}>Close</Button>
              </DialogFooter>
            </>
          )}
          {asked && 'file' in asked && (
            <>
              <DialogHeader>
                <DialogTitle className="wrap-anywhere">Add {readable(asked.file.name)}</DialogTitle>
                <DialogDescription className="text-pretty">
                  {[`It has ${pagesIn(asked.file.pageCount)}.`, ...asked.loses.map((one) => LOSES[one])].join(' ')}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setOpen(false)}>
                  Cancel
                </Button>
                {current < pages.length && (
                  <Button variant="outline" onClick={() => void add(asked, pages[current - 1].pageId)}>
                    After page {current}
                  </Button>
                )}
                <Button onClick={() => void add(asked)}>{current < pages.length ? 'At the end' : 'Add'}</Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}
