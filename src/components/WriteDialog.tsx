import { useId, useState, type FormEvent } from 'react'
import { PickerFooter } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import type { RequestField } from '@/lib/request/layer'
import { MOST_NAME, MOST_TEXT } from '@/lib/request/manifest'

interface WriteDialogProps {
  open: boolean
  field?: RequestField
  value?: object
  /** Puts it in the field. False when it doesn't fit. */
  onWrite: (text: string) => boolean
  onClose: () => void
  onClosed: () => void
}

/** What a person types for a name or text field of a request. */
export function WriteDialog({ open, field, value, onWrite, onClose, onClosed }: WriteDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent
        showCloseButton={false}
        className="max-h-dvh overflow-y-auto"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onClosed()
        }}
      >
        {field && <Write key={field.id} field={field} value={value && 'text' in value ? String(value.text) : ''} onWrite={onWrite} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  )
}

function Write({ field, value, onWrite, onClose }: { field: RequestField; value: string } & Pick<WriteDialogProps, 'onWrite' | 'onClose'>) {
  const id = useId()
  const [text, setText] = useState(value)
  const [over, setOver] = useState(false)
  const isName = field.type === 'name'
  const submit = (event: FormEvent) => {
    event.preventDefault()
    setOver(!onWrite(text))
  }
  const input = {
    id,
    value: text,
    maxLength: isName ? MOST_NAME : MOST_TEXT,
    'aria-invalid': over || undefined,
    'aria-describedby': over ? `${id}-over` : undefined,
    onChange: (event: { target: { value: string } }) => {
      setText(event.target.value)
      setOver(false)
    },
  }
  return (
    <form onSubmit={submit} className="grid gap-4 short:gap-2">
      <DialogHeader>
        <DialogTitle>{isName ? 'Your name' : 'Your text'}</DialogTitle>
        <DialogDescription>{field.required ? 'This field is required.' : 'You can leave this empty.'}</DialogDescription>
      </DialogHeader>
      <div className="grid gap-1.5">
        <label htmlFor={id} className="font-medium">
          {isName ? 'Full name' : 'Text'}
        </label>
        {isName ? (
          <Input {...input} autoComplete="name" />
        ) : (
          <textarea
            {...input}
            rows={3}
            className="w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive md:text-sm dark:bg-input/30"
          />
        )}
        {over && (
          <p id={`${id}-over`} role="alert" className="text-pretty text-destructive">
            That's too long for the box on the page. Make it shorter.
          </p>
        )}
      </div>
      <PickerFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit">Done</Button>
      </PickerFooter>
    </form>
  )
}
