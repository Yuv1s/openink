import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Eraser, Undo2 } from 'lucide-react'
import SignaturePad from 'signature_pad'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

const INK = '#16181d'
const LARGEST = { width: 160, height: 56 } // points: about the room a paper form leaves for a signature
const LONG_SIDE = 1600 // pixels, ten for each of those points, so it prints sharp

/** A signature cropped to its ink, and the size it goes on a page at, in points. */
export interface Drawn {
  id: string
  png: Blob
  width: number
  height: number
}

interface SignatureDialogProps {
  open: boolean
  onCancel: () => void
  onUse: (drawn: Drawn) => void
  /** Once it has gone: puts the focus where the person carries on. */
  onClosed: () => void
}

/** Where a signature is drawn (S3): a sheet from the bottom on a phone. */
export function SignatureDialog({ open, onCancel, onUse, onClosed }: SignatureDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onCancel}>
      <DialogContent
        showCloseButton={false}
        className="max-h-dvh overflow-y-auto max-sm:top-auto max-sm:bottom-0 max-sm:max-w-full max-sm:translate-y-0 max-sm:rounded-b-none sm:max-w-xl max-sm:data-closed:zoom-out-100 max-sm:data-closed:slide-out-to-bottom max-sm:data-open:zoom-in-100 max-sm:data-open:slide-in-from-bottom"
        onInteractOutside={(event) => event.preventDefault()} // a stroke that slips off the pad must not lose the drawing
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          onClosed()
        }}
      >
        <Draw onCancel={onCancel} onUse={onUse} />
      </DialogContent>
    </Dialog>
  )
}

function Draw({ onCancel, onUse }: Pick<SignatureDialogProps, 'onCancel' | 'onUse'>) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const pad = useRef<SignaturePad>(undefined)
  const [strokes, setStrokes] = useState(0)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const element = canvas.current!
    const drawing = new SignaturePad(element, {
      penColor: INK,
      minWidth: 1,
      maxWidth: 3.5,
      canvasContextOptions: { willReadFrequently: true }, // by inkBox
    })
    pad.current = drawing
    drawing.addEventListener('beginStroke', () => setStrokes(drawing.toData().length + 1)) // it isn't in the data yet
    const size = new ResizeObserver(() => fitPad(element, drawing))
    size.observe(element)
    return () => {
      size.disconnect()
      drawing.off()
    }
  }, [])

  const keep = (count: number) => {
    const drawing = pad.current!
    drawing.fromData(drawing.toData().slice(0, count))
    setStrokes(drawing.toData().length)
  }
  const undo = () => keep(Math.max(strokes - 1, 0))

  const use = async () => {
    if (!strokes) return
    try {
      onUse(await cropToInk(canvas.current!, pad.current!))
    } catch {
      setFailed(true)
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'z') return
    event.preventDefault()
    undo()
  }

  return (
    <div className="grid gap-4" onKeyDown={onKeyDown}>
      <DialogHeader>
        <DialogTitle>Draw your signature</DialogTitle>
        <DialogDescription className="text-pretty">Use your finger, a pen or the mouse. Your signature stays on this device.</DialogDescription>
      </DialogHeader>
      <div className="grid gap-1">
        {/* Paper, so white in the dark too. */}
        <div className="relative h-[min(14rem,36dvh)] overflow-hidden rounded-md bg-white ring-1 ring-foreground/15">
          <div aria-hidden className="pointer-events-none absolute inset-x-6 bottom-[26%] border-b border-black/20 sm:inset-x-10">
            {strokes === 0 && <p className="pb-2 text-center text-black/60">Sign here</p>}
          </div>
          <canvas ref={canvas} role="img" aria-label="Signature pad" className="absolute inset-0 size-full cursor-crosshair" />
        </div>
        <div className="flex justify-end gap-1">
          <Button variant="ghost" aria-disabled={!strokes} onClick={undo}>
            <Undo2 className="size-5" strokeWidth={1.5} aria-hidden />
            Undo stroke
          </Button>
          <Button variant="ghost" aria-disabled={!strokes} onClick={() => keep(0)}>
            <Eraser className="size-5" strokeWidth={1.5} aria-hidden />
            Clear
          </Button>
        </div>
      </div>
      {failed && (
        <p role="alert" className="text-destructive">
          That didn't work. Try again.
        </p>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button aria-disabled={!strokes} onClick={use}>
          Use signature
        </Button>
      </DialogFooter>
    </div>
  )
}

// Gives the canvas the pixels its size on screen needs, which clears it, and draws the strokes again. Turning a phone
// makes the pad lower or narrower: what no longer fits is made smaller, so no part of a signature is cut off.
function fitPad(canvas: HTMLCanvasElement, pad: SignaturePad) {
  const { offsetWidth, offsetHeight } = canvas
  if (!offsetWidth || !offsetHeight) return
  const context = canvas.getContext('2d')!
  const ink = pad.isEmpty() ? undefined : inkBox(canvas, context)
  const ratio = Math.max(window.devicePixelRatio, 1)
  canvas.width = offsetWidth * ratio
  canvas.height = offsetHeight * ratio
  context.scale(ratio, ratio)
  const fit = ink ? Math.min(1, offsetWidth / (ink.x + ink.width), offsetHeight / (ink.y + ink.height)) : 1
  pad.fromData(
    pad.toData().map((group) => ({
      ...group,
      minWidth: group.minWidth * fit,
      maxWidth: group.maxWidth * fit,
      points: group.points.map((point) => ({ ...point, x: point.x * fit, y: point.y * fit })),
    })),
  )
}

// Where the ink is, in CSS pixels. Read from the pixels, as a curve can pass outside the points it was drawn through.
function inkBox({ width, height }: HTMLCanvasElement, context: CanvasRenderingContext2D) {
  const { data } = context.getImageData(0, 0, width, height)
  let [left, top, right, bottom] = [width, height, 0, 0]
  for (let pixel = 0; pixel < width * height; pixel++) {
    if (!data[pixel * 4 + 3]) continue
    const [x, y] = [pixel % width, Math.floor(pixel / width)]
    left = Math.min(left, x)
    top = Math.min(top, y)
    right = Math.max(right, x + 1)
    bottom = Math.max(bottom, y + 1)
  }
  const ratio = context.getTransform().a
  return { x: left / ratio, y: top / ratio, width: (right - left) / ratio, height: (bottom - top) / ratio }
}

// The strokes drawn again at print size, with nothing around them.
async function cropToInk(canvas: HTMLCanvasElement, pad: SignaturePad): Promise<Drawn> {
  const ink = inkBox(canvas, canvas.getContext('2d')!)
  const scale = LONG_SIDE / Math.max(ink.width, ink.height)
  const picture = document.createElement('canvas')
  picture.width = Math.ceil(ink.width * scale)
  picture.height = Math.ceil(ink.height * scale)
  picture.getContext('2d')!.setTransform(scale, 0, 0, scale, -ink.x * scale, -ink.y * scale)
  const pen = new SignaturePad(picture)
  pen.off()
  pen.fromData(pad.toData())
  const png = await new Promise<Blob | null>((resolve) => picture.toBlob(resolve))
  if (!png) throw new Error('The browser made no picture')
  const fit = Math.min(72 / 96, LARGEST.width / ink.width, LARGEST.height / ink.height) // never larger than drawn
  return { id: crypto.randomUUID(), png, width: ink.width * fit, height: ink.height * fit }
}
