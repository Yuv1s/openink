import { useId, useState } from 'react'
import { CopyMessage, WriteEmail } from '@/components/SendSteps'
import { PickerFooter } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { readable } from '@/lib/outside'
import type { Manifest, Person } from '@/lib/request/layer'
import { declineFor, draftOf, MOST_OF_DRAFT } from '@/lib/request/message'

const MOST_REASON = 200 // letters

interface DeclineDialogProps {
  open: boolean
  manifest: Manifest
  person: Person
  onClose: () => void
  onClosed: () => void
}

/** Tells the sender that this person won't sign. The file stays as it is. */
export function DeclineDialog({ open, manifest: { title, sender }, person, onClose, onClosed }: DeclineDialogProps) {
  const id = useId()
  const [reason, setReason] = useState('')
  const [said, setSaid] = useState('')
  const message = declineFor({ title, sender: sender.name, from: person.name, reason })
  const isLong = draftOf(message, sender).length >= MOST_OF_DRAFT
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
        <DialogHeader>
          <DialogTitle>Decline to sign</DialogTitle>
          <DialogDescription className="text-pretty [overflow-wrap:anywhere]">
            Tell {readable(sender.name)} by email. Nothing is sent until you send it, and the PDF doesn't change.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5">
          <label htmlFor={id} className="font-medium">
            Reason (optional)
          </label>
          <textarea
            id={id}
            rows={3}
            maxLength={MOST_REASON}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            className="w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 md:text-sm dark:bg-input/30"
          />
        </div>
        <p role="status" className="text-pretty empty:absolute">
          {said || (isLong && 'This is too long to open as an email. Shorten the reason, or copy the message and paste it into one.')}
        </p>
        <PickerFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
          <CopyMessage message={message} onSaid={setSaid} />
          {!isLong && <WriteEmail message={message} to={sender} />}
        </PickerFooter>
      </DialogContent>
    </Dialog>
  )
}
