import { useCallback, useId, useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { readable } from '@/lib/outside'
import type { AskPassword } from '@/opening'

/**
 * Asks for a PDF's password. `ask` opens the dialog, or says the last password was wrong if it is still open, and
 * waits for an answer. After one the dialog stays, busy, until the next `ask` or `close`. Render `dialog`.
 */
export function usePasswordPrompt() {
  const [open, setOpen] = useState(false)
  const [step, setStep] = useState<'asking' | 'wrong' | 'opening'>('asking')
  const [file, setFile] = useState<string>()
  const answer = useRef<(password?: string) => void>(undefined)
  const input = useRef<HTMLInputElement>(null)
  const id = useId()

  const ask = useCallback<AskPassword>((wrong, file) => {
    setOpen(true)
    setFile(file)
    setStep(wrong ? 'wrong' : 'asking')
    input.current?.focus()
    input.current?.select()
    return new Promise((resolve) => (answer.current = resolve))
  }, [])
  const close = useCallback(() => setOpen(false), [])

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (step === 'opening') return
    setStep('opening')
    answer.current?.(input.current!.value)
  }

  const dialog = (
    <Dialog open={open} onOpenChange={() => step !== 'opening' && answer.current?.()}>
      <DialogContent showCloseButton={false}>
        <form onSubmit={submit} className="grid gap-5">
          <DialogHeader>
            <DialogTitle className="wrap-anywhere">{file ? readable(file) : 'This PDF'} needs a password</DialogTitle>
            <DialogDescription className="text-pretty">
              OpenInk uses it on this device to open the file, and never saves it.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <label htmlFor={id} className="font-medium">
              Password
            </label>
            <Input
              ref={input}
              id={id}
              type="password"
              autoComplete="off"
              required
              readOnly={step === 'opening'}
              aria-invalid={step === 'wrong'}
              aria-describedby={step === 'wrong' ? `${id}-wrong` : undefined}
            />
            {step === 'wrong' && (
              <p id={`${id}-wrong`} role="alert" className="text-destructive">
                That password didn't work.
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={step === 'opening'} onClick={() => answer.current?.()}>
              Cancel
            </Button>
            <Button type="submit" aria-disabled={step === 'opening'}>
              {step === 'opening' ? 'Opening…' : 'Open'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
  return { ask, close, dialog }
}
