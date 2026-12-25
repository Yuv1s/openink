import { useId, useState } from 'react'
import { Finish, InkRow, type MakerProps } from '@/components/SignatureDialog'
import { Input } from '@/components/ui/input'
import type { SignatureKind } from '@/lib/edit/items'
import { initialsOf, makeSignature } from '@/lib/ink'

// Open licences, served with the app (index.css).
const HANDS = [
  { family: 'Herr Von Muellerhoff', name: 'Flowing' },
  { family: 'Sacramento', name: 'Smooth' },
  { family: 'Caveat', name: 'Plain' },
]

const fontOf = (family: string) => `"${family}", cursive`

async function write(kind: SignatureKind, text: string, family: string, ink: string) {
  const font = `100px ${fontOf(family)}`
  await document.fonts.load(font, text)
  const ruler = document.createElement('canvas').getContext('2d')!
  ruler.font = font
  const size = ruler.measureText(text)
  const box = {
    left: -size.actualBoundingBoxLeft - 1, // and a pixel for soft edges
    top: -size.actualBoundingBoxAscent - 1,
    width: size.actualBoundingBoxLeft + size.actualBoundingBoxRight + 2,
    height: size.actualBoundingBoxAscent + size.actualBoundingBoxDescent + 2,
  }
  return makeSignature(kind, 'type', ink, box, (context) => {
    context.font = font
    context.fillStyle = ink
    context.fillText(text, 0, 0)
  })
}

/** Makes text smaller where it is too wide for what it is in, also once its font has loaded. */
function fitWidth(text: HTMLElement) {
  const around = text.parentElement!
  const size = new ResizeObserver(() => {
    text.style.scale = String(Math.min(1, (around.clientWidth * 0.85) / text.offsetWidth))
  })
  size.observe(text)
  size.observe(around)
  return () => size.disconnect()
}

/** The person's name or initials in a choice of handwriting. */
export function TypeSignature({ kind, name, initials: said, ink, onInk, finish }: MakerProps & { name: string; initials?: string }) {
  const initials = kind === 'initials'
  const [typed, setTyped] = useState(initials ? said || initialsOf(name) : name)
  const [family, setFamily] = useState(HANDS[0].family)
  const id = useId()
  const text = typed.trim()
  const shown = text || (initials ? 'AB' : 'Your name')
  return (
    <div className="grid gap-4 short:gap-2">
      <div className="grid gap-2 short:grid-cols-[auto_1fr] short:items-center">
        <label htmlFor={id} className="font-medium">
          {initials ? 'Your initials' : 'Your name'}
        </label>
        <Input
          id={id}
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          maxLength={initials ? 10 : 80}
          autoComplete={initials ? 'off' : 'name'}
          spellCheck={false}
        />
      </div>
      <div className="grid gap-1">
        <fieldset className="grid gap-2 sm:grid-cols-3 short:grid-cols-3">
          <legend className="sr-only">Handwriting</legend>
          {HANDS.map((hand) => (
            <label
              key={hand.family}
              className="relative grid h-16 cursor-pointer grid-cols-1 place-items-center overflow-hidden rounded-md bg-white ring-1 ring-foreground/15 transition-shadow duration-150 ease-out hover:ring-foreground/30 has-checked:ring-2 has-checked:ring-primary has-focus-visible:ring-4 has-focus-visible:ring-ring/60 sm:h-24"
            >
              <input
                type="radio"
                name={`${id}-hand`}
                aria-label={hand.name}
                checked={family === hand.family}
                onChange={() => setFamily(hand.family)}
                className="sr-only"
              />
              <span
                ref={fitWidth}
                aria-hidden
                className="text-[2.5rem] leading-none whitespace-nowrap"
                style={{ fontFamily: fontOf(hand.family), color: ink, opacity: text ? 1 : 0.35 }}
              >
                {shown}
              </span>
            </label>
          ))}
        </fieldset>
        <InkRow ink={ink} onInk={onInk} />
      </div>
      <Finish {...finish} make={text ? () => write(kind, text, family, ink) : undefined} />
    </div>
  )
}
