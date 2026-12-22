import { dropAt, type ShownPage } from '@/lib/edit/geometry'
import type { Content } from '@/lib/edit/items'
import { layOut, type Parts } from '@/lib/edit/parts'
import { LINE_HEIGHT, roomBelow, textOf } from '@/lib/edit/text'
import type { Size } from '@/lib/render/layout'
import { cn } from '@/lib/utils'

/** What an item shows. Ink is a picture's transparency, painted in the item's own colour. */
export function Face({ content, parts: { own, line }, picture }: { content: Content; parts: Parts; picture?: string }) {
  const text = textOf(content)
  const { ink: color } = content.props
  return (
    <>
      {text === undefined ? (
        <span
          data-ink
          className="absolute bg-current text-black forced-color-adjust-none"
          style={{ ...own, color, maskImage: picture && `url("${picture}")`, maskSize: '100% 100%' }}
        />
      ) : (
        <span
          className="absolute whitespace-pre text-black forced-color-adjust-none"
          style={{ ...own, color, fontSize: own.height / LINE_HEIGHT, lineHeight: `${own.height}px` }}
        >
          {text}
        </span>
      )}
      {line && (
        <span
          data-id-line
          className="absolute overflow-clip border-t border-neutral-400 text-left whitespace-pre text-neutral-600 forced-color-adjust-none"
          style={{ ...line.box, fontSize: line.size, lineHeight: `${line.box.height}px` }}
        >
          {line.says}
        </span>
      )}
    </>
  )
}

interface GhostProps {
  content: Content
  picture?: string
  /** In points. */
  size: Size
  signer: string
  pages: readonly ShownPage[]
  column: HTMLElement
  /** Where the pointer is in the window. */
  at: { x: number; y: number }
  /** Off the document, where letting go puts nothing down. */
  faint: boolean
}

/** What is about to be placed, under the pointer, at the size it would have on the page nearest to it. */
export function Ghost({ content, picture, size, signer, pages, column, at, faint }: GhostProps) {
  if (!pages.length) return null
  const { top, left } = column.getBoundingClientRect()
  const { page, rect } = dropAt(pages, { top: at.y - top, left: at.x - left }, size, roomBelow(content))
  const parts = layOut(content, rect, page, signer)
  const { frame, own } = parts
  return (
    <div
      data-ghost
      aria-hidden
      className={cn('pointer-events-none fixed z-50 select-none', faint ? 'opacity-35' : 'opacity-70')}
      style={{ left: at.x - own.left - own.width / 2, top: at.y - own.top - own.height / 2, width: frame.width, height: frame.height }}
    >
      <Face content={content} parts={parts} picture={picture} />
    </div>
  )
}
