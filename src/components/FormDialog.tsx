import { useRef, useState, type FormEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { PickerFooter } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { explain } from '@/opening'

export interface FormDialogProps {
  open: boolean
  onClose: () => void
  /** Once it has gone: puts the focus where the person carries on. */
  onClosed: () => void
}

/** What a form in it needs: `busy` while something runs that can't be called off, so it isn't closed as if it could. */
export interface InDialog {
  busy: { current: boolean }
  onCancel: () => void
}

export function FormDialog({ open, onClose, onClosed, children }: FormDialogProps & { children: (inside: InDialog) => ReactNode }) {
  const busy = useRef(false)
  const close = () => busy.current || onClose()
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        showCloseButton={false}
        className="max-h-dvh overflow-y-auto"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onClosed()
        }}
      >
        {children({ busy, onCancel: close })}
      </DialogContent>
    </Dialog>
  )
}

interface FormShellProps<Made> extends InDialog {
  title: string
  about: ReactNode
  submit: [says: string, meanwhile: string]
  destructive?: boolean
  /** Gives nothing when something in a field is wrong, and has said so there. */
  run: (data: FormData) => Promise<Made | undefined>
  onDone: (made: Made) => void
  /** Why it failed, where that isn't what `explain` says. */
  why?: (error: unknown) => string | undefined
  children?: ReactNode
}

export function FormShell<Made>({ title, about, submit, destructive, run, why, busy, onCancel, onDone, children }: FormShellProps<Made>) {
  const [working, setWorking] = useState(false)
  const [failure, setFailure] = useState('')
  const submitted = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy.current) return
    const form = event.currentTarget
    const data = new FormData(form) // read before the fields are off, when it would be empty
    const set = (now: boolean) => flushSync(() => setWorking((busy.current = now)))
    form.querySelector<HTMLElement>('[type=submit]')?.focus() // the fields go off, so none can keep the focus
    set(true)
    setFailure('')
    let made: Made | undefined
    try {
      made = await run(data)
    } catch (error) {
      setFailure(why?.(error) ?? explain(error))
    }
    set(false)
    if (made) onDone(made)
    else form.querySelector<HTMLElement>('[aria-invalid]')?.focus()
  }
  return (
    <form onSubmit={(event) => void submitted(event)} noValidate className="grid gap-5">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="text-pretty">{about}</DialogDescription>
      </DialogHeader>
      {children && (
        <fieldset disabled={working} className="grid min-w-0 gap-4">
          {children}
        </fieldset>
      )}
      {failure && (
        <p role="alert" className="text-pretty text-destructive">
          {failure}
        </p>
      )}
      <PickerFooter>
        <Button type="button" variant="outline" aria-disabled={working} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant={destructive ? 'destructive' : 'default'} aria-disabled={working}>
          {submit[working ? 1 : 0]}
        </Button>
      </PickerFooter>
    </form>
  )
}
