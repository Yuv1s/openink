import { dropAt, type ShownPage } from '@/lib/edit/geometry'
import { askSays, inkOf, isCover, lineArt, type Content } from '@/lib/edit/items'
import { layOut, type Parts } from '@/lib/edit/parts'
import { fontOf, roomBelow, textOf, typeIn } from '@/lib/edit/text'
import type { Size } from '@/lib/render/layout'
import { cn } from '@/lib/utils'

interface FaceProps {
  content: Content
  parts: Parts
  picture?: string
  /** The name of the person a field is for. */
  who?: string
}

/** What an item shows. Ink is a picture's transparency, painted in the item's own colour, if it has one. */
export function Face({ content, parts: { own, line }, picture, who }: FaceProps) {
  // The white box that the PDF will have there, which hides what is under it (D79).
  if (content.type === 'ask') {
    const { field, ink } = content.props
    return (
      <span
        data-ask
        className="absolute flex items-center overflow-clip bg-white text-left outline-1 -outline-offset-1 outline-current forced-color-adjust-none"
        style={{ ...own, color: ink }}
      >
        {field !== 'checkbox' && (
          <span className="truncate px-[0.4em] leading-none font-medium" style={{ fontSize: Math.min(12, own.height * 0.6), lineHeight: 1.3 }}>
            {askSays(content.props, who)}
          </span>
        )}
      </span>
    )
  }
  const text = textOf(content)
  const color = inkOf(content)
  const art = lineArt(content)
  return (
    <>
      {art ? (
        <svg
          viewBox={`0 0 ${art.w} ${art.h}`}
          preserveAspectRatio="none"
          fill="none"
          stroke={color}
          strokeWidth={art.width}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="absolute"
          style={own}
        >
          <path d={art.path} />
        </svg>
      ) : isCover(content) ? (
        <span
          data-cover
          className={cn('absolute forced-color-adjust-none', content.type === 'highlight' && 'mix-blend-multiply')}
          style={{ ...own, backgroundColor: color }}
        />
      ) : content.type === 'image' ? (
        <img src={picture} alt="" draggable={false} className="absolute max-w-none forced-color-adjust-none" style={own} />
      ) : text === undefined ? (
        <span
          data-ink
          className="absolute bg-current text-black forced-color-adjust-none"
          style={{ ...own, color, maskImage: picture && `url("${picture}")`, maskSize: '100% 100%' }}
        />
      ) : (
        <span
          className="absolute text-left whitespace-pre text-black forced-color-adjust-none"
          style={{ ...own, color, ...typeIn(own.height, text, fontOf(content)) }}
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
  who?: string
  /** Off the document, where letting go puts nothing down. */
  faint: boolean
}

/** What is about to be placed, under the pointer, at the size it would have on the page nearest to it. */
export function Ghost({ content, picture, size, signer, pages, column, at, who, faint }: GhostProps) {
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
      <Face {...{ content, parts, picture, who }} />
    </div>
  )
}
