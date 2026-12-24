import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { Editor } from '@/lib/edit/editor'
import { keepOn, toColumn, upright } from '@/lib/edit/geometry'
import { NAMES, type Item, type Written } from '@/lib/edit/items'
import { boxFor, breakLines, fontOf, roomAcross, showBroken, typeIn } from '@/lib/edit/text'
import type { Sheet } from '@/lib/edit/together'

const HINT = 'Type here'

/** Text being written on a page. */
export interface Writing {
  /** Of the item it is or will be. */
  id: string
  pageId: string
  /** As it was when it began. */
  content: Written
  /** Where its top left is on the page as shown, and its size, in points. */
  x: number
  y: number
  size: number
}

interface WriteTextProps {
  writing: Writing
  page: Sheet
  editor: Editor
  /** The item as it is now, if there is one. */
  item?: Item
  /** Always called by the time something else has the focus. */
  onEnd: () => void
  /** Gives the item the focus, or the document when there is none. */
  focusItem: () => void
}

/**
 * A box to write in, just where the text goes and as it will look. Every change is an ordinary one, saved at once, and
 * all of them are one step to undo. While it is empty, there is no item.
 */
export function WriteText({ writing, page, editor, item, onEnd, focusItem }: WriteTextProps) {
  const { id, pageId, content, x, y, size } = writing
  const area = useRef<HTMLTextAreaElement>(null)
  const typing = useRef(false)
  const [text, setText] = useState(content.props.text)
  const [wrote, setWrote] = useState(item)
  const many = content.type === 'text' // lines
  // In the frame of the click, or a phone shows no keyboard.
  useLayoutEffect(() => {
    area.current!.focus()
    area.current!.setSelectionRange(text.length, text.length)
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once
  }, [])

  const rectFor = (text: string) => keepOn(page, { x, y, ...boxFor(text, size, fontOf(content)) })
  // Undone, changed elsewhere, or read again after another tab changed it: what is shown here isn't it any more.
  const outOfDate = item !== wrote
  const end = useEffectEvent(onEnd)
  useEffect(() => {
    if (outOfDate) end()
  }, [outOfDate])

  const write = (composing = false) => {
    const typed = area.current!.value
    // A tab is as wide as the browser likes, on the page and in the copy.
    const plain = typed.replace(many ? /\t/g : /\s*[\n\t]\s*/g, ' ')
    const now = many && !composing ? breakLines(plain, roomAcross(page.width, x, size), size, fontOf(content)) : plain
    showBroken(area.current!, now)
    if (now === text) return
    setText(now)
    const after = now.trim() ? ({ ...content, ...upright(rectFor(now), page), id, pageId, props: { ...content.props, text: now } } as Item) : undefined
    setWrote(after)
    editor.write(id, after, typing.current)
    typing.current = true
  }

  const shown = text || HINT
  const { left, top, width, height } = toColumn(rectFor(shown), page)
  const type = typeIn(height, shown, fontOf(content))
  return (
    <textarea
      ref={area}
      data-writing
      aria-label={`${NAMES[content.type]}, page ${page.index + 1}`}
      placeholder={HINT}
      value={text}
      rows={1}
      wrap="off"
      maxLength={many ? 2000 : 80}
      autoComplete="off"
      onChange={(event) => write((event.nativeEvent as InputEvent).isComposing)}
      onCompositionEnd={() => write()}
      onBlur={(event) => {
        if (document.activeElement !== event.currentTarget) onEnd() // or only the window lost the focus
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || (event.key !== 'Escape' && (many || event.key !== 'Enter'))) return
        event.preventDefault()
        flushSync(() => area.current!.blur()) // the item can't have the focus until it shows again
        focusItem()
      }}
      // Room for the caret after the last letter.
      style={{ left, top, width: width + type.fontSize, height, color: content.props.ink, ...type }}
      className="pointer-events-auto absolute z-10 block resize-none overflow-hidden rounded-sm bg-transparent p-0 text-left whitespace-pre outline-2 outline-offset-4 outline-paper-accent forced-color-adjust-none placeholder:text-neutral-500"
    />
  )
}
