import { useId, useRef, type ComponentProps, type FormEvent, type ReactNode } from 'react'
import { PickerFooter } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import type { ProfileField } from '@/lib/edit/items'

const FIELDS: Record<ProfileField, { question: string; label: string; input: ComponentProps<'input'> }> = {
  name: { question: "What's your name?", label: 'Full name', input: { autoComplete: 'name' } },
  email: { question: "What's your email?", label: 'Email', input: { type: 'email', autoComplete: 'email' } },
  company: { question: "What's your company called?", label: 'Company', input: { autoComplete: 'organization' } },
  title: { question: "What's your job title?", label: 'Job title', input: { autoComplete: 'organization-title' } },
}

interface AskFieldProps {
  field: ProfileField
  why: string
  value?: string
  required?: boolean
  onAnswer: (text: string) => void
  /** The button that doesn't answer. */
  children: ReactNode
}

/** One question about the person, in a dialog. */
export function AskField({ field, why, value, required, onAnswer, children }: AskFieldProps) {
  const input = useRef<HTMLInputElement>(null)
  const id = useId()
  const { question, label, input: kind } = FIELDS[field]
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const text = input.current!.value.trim()
    if (required && !text) return input.current!.focus() // spaces alone get past the browser's own check
    onAnswer(text)
  }
  return (
    <form onSubmit={submit} className="grid gap-5 short:gap-3">
      <DialogHeader>
        <DialogTitle>{question}</DialogTitle>
        <DialogDescription className="text-pretty">{why}</DialogDescription>
      </DialogHeader>
      <div className="grid gap-2">
        <label htmlFor={id} className="font-medium">
          {label}
        </label>
        <Input ref={input} id={id} {...kind} defaultValue={value} required={required} maxLength={80} />
      </div>
      <PickerFooter>
        {children}
        <Button type="submit">Continue</Button>
      </PickerFooter>
    </form>
  )
}

/** What FieldDialog opens with. */
export interface Asking {
  field: ProfileField
  value: string
  /** It can be left out, and what comes after it still asked for. */
  skips?: boolean
}

interface FieldDialogProps {
  open: boolean
  asking?: Asking
  onCancel: () => void
  onSkip: () => void
  onAnswer: (field: ProfileField, text: string) => void
  /** Once it has gone: puts the focus where the person carries on. */
  onClosed: () => void
}

/** Asks for a name, email, company or title the first time it is placed, and to change it. */
export function FieldDialog({ open, asking, onCancel, onSkip, onAnswer, onClosed }: FieldDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onCancel}>
      <DialogContent
        showCloseButton={false}
        className="overflow-hidden"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onClosed()
        }}
      >
        {asking && (
          <AskField
            key={asking.field}
            field={asking.field}
            value={asking.value}
            required
            why="OpenInk will fill it in for you from now on. It's saved only on this device."
            onAnswer={(text) => onAnswer(asking.field, text)}
          >
            <Button type="button" variant="outline" onClick={asking.skips ? onSkip : onCancel}>
              {asking.skips ? 'Skip' : 'Cancel'}
            </Button>
          </AskField>
        )}
      </DialogContent>
    </Dialog>
  )
}
