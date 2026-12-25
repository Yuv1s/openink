import { useState } from 'react'
import { Check, Plus, Trash2 } from 'lucide-react'
import { BlobImage } from '@/components/BlobImage'
import { PickerFooter, type Leave } from '@/components/SignatureDialog'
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
import { DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { SignatureKind } from '@/lib/edit/items'
import { deleteSignature, listSignatures, setDefaultSignature, type NewSignature, type SignatureRecord } from '@/lib/store'
import { explain } from '@/opening'

interface SavedSignaturesProps {
  kind: SignatureKind
  saved: SignatureRecord[]
  onChanged: (saved: SignatureRecord[]) => void
  onUse: (signature: NewSignature) => void
  onNew: () => void
  leave: Leave
}

/** The signatures or initials kept on this device: choosing one to place, the default, and deleting. */
export function SavedSignatures({ kind, saved, onChanged, onUse, onNew, leave }: SavedSignaturesProps) {
  const initials = kind === 'initials'
  return (
    <>
      <DialogHeader>
        <DialogTitle>{initials ? 'Your initials' : 'Your signatures'}</DialogTitle>
        <DialogDescription className="text-pretty">
          Choose one to place. The {initials ? 'Initials' : 'Signature'} button places your default.
        </DialogDescription>
      </DialogHeader>
      <SignatureList {...{ kind, saved, onChanged, onUse }} />
      <PickerFooter>
        <Button variant="outline" onClick={leave.go}>
          {leave.says}
        </Button>
        <Button variant="outline" onClick={onNew}>
          <Plus className="size-5" strokeWidth={1.5} aria-hidden />
          {initials ? 'New initials' : 'New signature'}
        </Button>
      </PickerFooter>
    </>
  )
}

/** Those signatures or initials: the default, deleting, and using one where there is something to use it for. */
export function SignatureList({ kind, saved, onChanged, onUse }: Pick<SavedSignaturesProps, 'kind' | 'saved' | 'onChanged'> & Partial<Pick<SavedSignaturesProps, 'onUse'>>) {
  const [problem, setProblem] = useState<string>()
  const [changes, setChanges] = useState(0) // still being written: until then one that is being deleted is in the list
  const initials = kind === 'initials'

  const change = async (run: () => Promise<void>) => {
    setProblem(undefined)
    setChanges((count) => count + 1)
    try {
      await run()
      onChanged(await listSignatures(kind))
    } catch (error) {
      setProblem(explain(error))
    }
    setChanges((count) => count - 1)
  }

  return (
    <>
      <ul className="grid min-w-0 gap-2">
        {saved.map((signature, index) => {
          const name = `${kind} ${index + 1}`
          return (
            <li key={signature.id} className="flex items-center gap-1">
              {onUse ? (
                <button
                  type="button"
                  aria-label={`Use ${name}`}
                  aria-disabled={changes > 0}
                  onClick={() => {
                    if (!changes) onUse(signature)
                  }}
                  className="h-16 min-w-0 flex-1 rounded-md bg-white px-3 py-2 ring-1 ring-foreground/15 transition-shadow duration-150 ease-out outline-none hover:ring-2 hover:ring-primary focus-visible:ring-4 focus-visible:ring-ring/60"
                >
                  <BlobImage blob={signature.png} alt="" className="size-full object-contain" />
                </button>
              ) : (
                <div className="h-16 min-w-0 flex-1 rounded-md bg-white px-3 py-2 ring-1 ring-foreground/15">
                  <BlobImage blob={signature.png} alt={name[0].toUpperCase() + name.slice(1)} className="size-full object-contain" />
                </div>
              )}
              {signature.isDefault ? (
                <p className="flex w-28 items-center justify-center gap-1.5 text-muted-foreground">
                  <Check className="size-4" strokeWidth={1.5} aria-hidden />
                  Default
                </p>
              ) : (
                <Button
                  variant="ghost"
                  className="w-28"
                  aria-label={`Make ${name} the default`}
                  onClick={() => void change(() => setDefaultSignature(signature.id))}
                >
                  Make default
                </Button>
              )}
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant="ghost" size="icon" aria-label={`Delete ${name}`} title="Delete">
                    <Trash2 className="size-5" strokeWidth={1.5} />
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>{initials ? 'Delete these initials?' : 'Delete this signature?'}</AlertDialogTitle>
                    <AlertDialogDescription>
                      Documents you already placed {initials ? 'them' : 'it'} in don't change. You can't undo this.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction variant="destructive" onClick={() => void change(() => deleteSignature(signature.id))}>
                      Delete
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </li>
          )
        })}
      </ul>
      {problem && (
        <p role="alert" className="text-pretty text-destructive">
          {problem}
        </p>
      )}
    </>
  )
}
