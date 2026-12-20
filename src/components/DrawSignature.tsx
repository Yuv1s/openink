import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { Eraser, Undo2 } from 'lucide-react'
import SignaturePad from 'signature_pad'
import { Finish, InkRow, type MakerProps } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { inkBounds, makeSignature } from '@/lib/ink'

/** A pad to sign on with a finger, a pen or the mouse. */
export function DrawSignature({ kind, ink, onInk, finish }: MakerProps) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const pad = useRef<SignaturePad>(undefined)
  const [strokes, setStrokes] = useState(0)

  useEffect(() => {
    const element = canvas.current!
    const drawing = new SignaturePad(element, {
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

  useEffect(() => {
    const drawing = pad.current!
    drawing.penColor = ink
    drawing.fromData(drawing.toData().map((stroke) => ({ ...stroke, penColor: ink })))
  }, [ink])

  const keep = (count: number) => {
    const drawing = pad.current!
    drawing.fromData(drawing.toData().slice(0, count))
    setStrokes(drawing.toData().length)
  }
  const undo = () => keep(Math.max(strokes - 1, 0))

  // Drawing doesn't move the focus, so the keys may go anywhere in the dialog.
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (!canvas.current!.offsetWidth) return // another tab is showing
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'z') return
    event.preventDefault()
    undo()
  })
  useEffect(() => {
    const events = new AbortController()
    window.addEventListener('keydown', (event) => onKeyDown(event), { signal: events.signal })
    return () => events.abort()
  }, [])

  // The strokes drawn again at print size.
  const make = async () => {
    const box = inkBox(canvas.current!)
    if (!box) throw new Error('There is no ink')
    return makeSignature(kind, 'draw', ink, box, (context) => {
      const pen = new SignaturePad(context.canvas)
      pen.off()
      pen.fromData(pad.current!.toData())
    })
  }

  return (
    <div className="grid gap-4 short:gap-2">
      <div className="grid gap-1">
        {/* Paper, so white in the dark too. */}
        <div className="relative h-[min(14rem,36dvh)] overflow-hidden rounded-md bg-white ring-1 ring-foreground/15 short:h-[44dvh]">
          <div aria-hidden className="pointer-events-none absolute inset-x-6 bottom-[26%] border-b border-black/20 sm:inset-x-10">
            {strokes === 0 && (
              <div className="pb-2 text-center text-balance text-black/60">
                <p>{kind === 'initials' ? 'Put your initials here' : 'Sign here'}</p>
                <p className="hidden text-xs max-sm:portrait:pointer-coarse:block">Turn your phone sideways for more room</p>
              </div>
            )}
          </div>
          <canvas ref={canvas} role="img" aria-label="Signature pad" className="absolute inset-0 size-full cursor-crosshair" />
        </div>
        <InkRow ink={ink} onInk={onInk}>
          <Button variant="ghost" aria-disabled={!strokes} onClick={undo}>
            <Undo2 className="size-5" strokeWidth={1.5} aria-hidden />
            Undo stroke
          </Button>
          <Button variant="ghost" aria-disabled={!strokes} onClick={() => keep(0)}>
            <Eraser className="size-5" strokeWidth={1.5} aria-hidden />
            Clear
          </Button>
        </InkRow>
      </div>
      <Finish {...finish} make={strokes ? make : undefined} />
    </div>
  )
}

// Gives the canvas the pixels its size on screen needs, which clears it, and draws the strokes again. Turning a phone
// makes the pad lower or narrower: what no longer fits is made smaller, so no part of a signature is cut off.
function fitPad(canvas: HTMLCanvasElement, pad: SignaturePad) {
  const { offsetWidth, offsetHeight } = canvas
  if (!offsetWidth || !offsetHeight) return
  const context = canvas.getContext('2d')!
  const ink = pad.isEmpty() ? undefined : inkBox(canvas)
  const ratio = Math.max(window.devicePixelRatio, 1)
  canvas.width = offsetWidth * ratio
  canvas.height = offsetHeight * ratio
  context.scale(ratio, ratio)
  const fit = ink ? Math.min(1, offsetWidth / (ink.left + ink.width), offsetHeight / (ink.top + ink.height)) : 1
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
function inkBox(canvas: HTMLCanvasElement) {
  const { width, height } = canvas
  const context = canvas.getContext('2d')!
  const box = inkBounds(context.getImageData(0, 0, width, height).data, width, height)
  const ratio = context.getTransform().a
  return box && { left: box.left / ratio, top: box.top / ratio, width: box.width / ratio, height: box.height / ratio }
}
