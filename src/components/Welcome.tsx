import { Download, FileUp, Signature } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { hasLinks } from '@/lib/link/courier'

const STEPS = [
  { icon: FileUp, mouse: 'Drop a PDF', finger: 'Open a PDF', about: 'Contracts, leases, forms: any PDF up to 100 MB.' },
  { icon: Signature, mouse: 'Drag in your signature', finger: 'Tap where you sign', about: 'Draw it, type it or use a photo of it.' },
  { icon: Download, mouse: 'Finish and download', finger: 'Finish and download', about: 'You get a signed copy. With the seal on, many PDF apps can tell if it was changed later.' },
]

interface WelcomeProps {
  open: boolean
  onClose: () => void
  onClosed: () => void
}

/** The first run, once: how it goes, on one screen. A PDF can be dropped or pasted over it. */
export function Welcome({ open, onClose, onClosed }: WelcomeProps) {
  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent
        showCloseButton={false}
        className="max-h-dvh gap-6 overflow-y-auto sm:max-w-2xl sm:p-8"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onClosed()
        }}
      >
        <DialogHeader className="sm:text-center">
          <DialogTitle className="text-xl font-semibold text-balance">Sign a PDF in three steps</DialogTitle>
          <DialogDescription className="text-pretty">{hasLinks ? 'No account needed.' : 'No account and no upload.'} Your files stay on this device unless you send them.</DialogDescription>
        </DialogHeader>
        <ol className="grid gap-5 sm:grid-cols-3 sm:gap-4">
          {STEPS.map(({ icon: Icon, mouse, finger, about }) => (
            <li key={mouse} className="flex items-start gap-4 sm:flex-col sm:items-center sm:rounded-lg sm:bg-muted/50 sm:p-5 sm:text-center">
              <span className="grid size-12 shrink-0 place-items-center rounded-lg bg-primary/8 text-primary dark:bg-primary/15">
                <Icon className="size-6" strokeWidth={1.5} aria-hidden />
              </span>
              <span className="grid gap-1">
                <strong className="text-base font-semibold text-balance">
                  <span className="pointer-coarse:hidden">{mouse}</span>
                  <span className="hidden pointer-coarse:inline">{finger}</span>
                </strong>
                <span className="text-pretty text-muted-foreground">{about}</span>
              </span>
            </li>
          ))}
        </ol>
        <DialogClose asChild>
          <Button size="lg" className="sm:justify-self-center">
            Get started
          </Button>
        </DialogClose>
      </DialogContent>
    </Dialog>
  )
}
