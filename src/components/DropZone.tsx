import { useEffect, useEffectEvent, useState, type RefObject } from 'react'
import { FileUp } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { hasFiles } from '@/opening'

interface DropZoneProps {
  /** What to do here, for a mouse and for a finger. */
  drop: string
  tap: string
  /** What is happening, while it is. */
  busy?: string
  /** What letting go of a dragged file does. */
  release: string
  error?: string
  /** Once there is something else to see. */
  small?: boolean
  inputRef?: RefObject<HTMLInputElement | null>
  onFile: (file: File) => void
}

/** Takes a PDF that is chosen here, or dropped or pasted anywhere in the window. */
export function DropZone({ drop, tap, busy, release, error, small, inputRef, onFile }: DropZoneProps) {
  const [dragging, setDragging] = useState(false)
  const take = (file?: File) => {
    if (file && !busy) onFile(file)
  }

  const onDrag = useEffectEvent((event: DragEvent) => {
    if (!hasFiles(event)) return
    event.preventDefault() // or the browser opens the file itself
    setDragging(event.type === 'dragover')
    if (event.type === 'drop') take(event.dataTransfer?.files[0])
  })
  const onDragLeave = useEffectEvent((event: DragEvent) => {
    if (!event.relatedTarget) setDragging(false) // it left the window, not just one element for another
  })
  const onPaste = useEffectEvent((event: ClipboardEvent) => take(event.clipboardData?.files[0]))
  useEffect(() => {
    const events = new AbortController()
    const { signal } = events
    window.addEventListener('dragover', (event) => onDrag(event), { signal })
    window.addEventListener('drop', (event) => onDrag(event), { signal })
    window.addEventListener('dragleave', (event) => onDragLeave(event), { signal })
    window.addEventListener('paste', (event) => onPaste(event), { signal })
    return () => events.abort()
  }, [])

  return (
    <div className="grid gap-3">
      <label
        aria-busy={!!busy}
        className={cn(
          'flex cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed border-foreground/20 bg-card px-6 text-center shadow-[0_24px_64px_-32px_rgb(0_0_0/0.12)] transition-[border-color,box-shadow] duration-200 ease-out hover:border-primary/50 has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/50 aria-busy:pointer-events-none',
          small ? 'py-6' : 'min-h-80 py-12 sm:min-h-96',
        )}
      >
        {!small && (
          <span className="mb-6 grid size-14 place-items-center rounded-lg bg-primary/8 text-primary dark:bg-primary/15">
            <FileUp className="size-6" strokeWidth={1.5} aria-hidden />
          </span>
        )}
        <span className={cn('font-semibold text-balance pointer-coarse:hidden', small ? 'text-base' : 'text-2xl')}>{drop}</span>
        <span className={cn('hidden font-semibold text-balance pointer-coarse:block', small ? 'text-base' : 'text-2xl')}>{tap}</span>
        <span className={cn(buttonVariants({ size: 'lg', variant: small ? 'secondary' : 'default' }), small ? 'mt-4' : 'mt-6')}>
          {busy ?? 'Choose a file'}
        </span>
        {!small && <span className="mt-4 text-sm text-muted-foreground pointer-coarse:hidden">or paste one</span>}
        <input
          ref={inputRef}
          type="file"
          accept="application/pdf,.pdf"
          className="sr-only"
          onChange={({ target }) => {
            const file = target.files?.[0]
            target.value = '' // so choosing the same file again counts as a change
            take(file)
          }}
        />
      </label>
      <p role="status" className="sr-only">
        {busy}
      </p>
      {error && (
        <p role="alert" className="text-center text-sm text-pretty text-destructive">
          {error}
        </p>
      )}
      {dragging && !busy && (
        <div className="pointer-events-none fixed inset-0 z-50 animate-in bg-background/95 p-4 duration-150 ease-out fade-in-0">
          <div className="grid h-full place-items-center rounded-lg border-2 border-dashed border-primary text-2xl font-semibold text-primary">
            {release}
          </div>
        </div>
      )}
    </div>
  )
}
