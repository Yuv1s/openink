import { useEffect, useRef, useState } from 'react'
import { ImageUp } from 'lucide-react'
import { BlobImage } from '@/components/BlobImage'
import { Finish, InkRow, type MakerProps } from '@/components/SignatureDialog'
import { Button } from '@/components/ui/button'
import { makeSignature, PhotoError, readPhoto } from '@/lib/ink'

const WORDS = {
  unreadable: "OpenInk can't read that picture. Try a PNG or a JPEG.",
  'too-large': 'That picture is too large. Try one under 50 megapixels.',
  'no-ink': "OpenInk couldn't find any ink in that picture. Try dark ink on plain white paper.",
}

/** A photo or a scan of a signature, with the paper taken away. */
export function UploadSignature({ kind, ink, onInk, finish }: MakerProps) {
  const input = useRef<HTMLInputElement>(null)
  const after = useRef<HTMLCanvasElement>(null)
  const [photo, setPhoto] = useState<{ file: File; ink: HTMLCanvasElement }>()
  const [reading, setReading] = useState(false)
  const [problem, setProblem] = useState<string>()

  const choose = async (file?: File) => {
    if (!file || reading) return
    setReading(true)
    setProblem(undefined)
    try {
      setPhoto({ file, ink: await readPhoto(file) })
    } catch (error) {
      setPhoto(undefined)
      setProblem(WORDS[error instanceof PhotoError ? error.reason : 'unreadable'])
    }
    setReading(false)
  }

  useEffect(() => {
    if (!photo) return
    const canvas = after.current!
    canvas.width = photo.ink.width
    canvas.height = photo.ink.height
    const context = canvas.getContext('2d')!
    context.drawImage(photo.ink, 0, 0)
    context.globalCompositeOperation = 'source-in'
    context.fillStyle = ink
    context.fillRect(0, 0, canvas.width, canvas.height)
  }, [photo, ink])

  const make = () => {
    const picture = after.current!
    const { width, height } = picture
    const box = { left: 0, top: 0, width, height }
    return makeSignature(kind, 'upload', ink, box, (context) => context.drawImage(picture, 0, 0))
  }

  const paper = 'h-[min(9rem,30dvh)] w-full rounded-md bg-white object-contain p-2 ring-1 ring-foreground/15'
  return (
    <div className="grid gap-4 short:gap-2">
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg"
        hidden
        onChange={(event) => {
          void choose(event.target.files?.[0])
          event.target.value = '' // so the same file can be chosen again
        }}
      />
      {photo ? (
        <div className="grid gap-1">
          <div className="grid grid-cols-2 gap-3">
            <figure className="grid min-w-0 gap-1.5">
              <BlobImage blob={photo.file} alt="Your photo" className={paper} />
              <figcaption className="text-center text-xs text-muted-foreground">Before</figcaption>
            </figure>
            <figure className="grid min-w-0 gap-1.5">
              <canvas ref={after} role="img" aria-label="The ink found in it" className={paper} />
              <figcaption className="text-center text-xs text-muted-foreground">After</figcaption>
            </figure>
          </div>
          <InkRow ink={ink} onInk={onInk}>
            <Button variant="ghost" aria-disabled={reading} onClick={() => input.current!.click()}>
              {reading ? 'Reading…' : 'Choose another'}
            </Button>
          </InkRow>
        </div>
      ) : (
        <div className="grid place-items-center content-center gap-3 rounded-md border border-dashed border-foreground/25 p-6 text-center short:p-3">
          <ImageUp className="size-6 text-muted-foreground short:hidden" strokeWidth={1.5} aria-hidden />
          <p className="max-w-xs text-balance text-muted-foreground">
            Sign on plain white paper and take a photo of it, with nothing else in the picture.
          </p>
          <Button variant="outline" aria-disabled={reading} onClick={() => input.current!.click()}>
            {reading ? 'Reading…' : 'Choose a photo'}
          </Button>
        </div>
      )}
      {problem && (
        <p role="alert" className="text-pretty text-destructive">
          {problem}
        </p>
      )}
      <Finish {...finish} make={photo && !reading ? make : undefined} />
    </div>
  )
}
