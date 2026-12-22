import type { Box, Size } from '../render/layout'
import { around, lineUnder, toColumn, type Rect, type ShownPage } from './geometry'
import type { Content } from './items'
import { aspectOf, ID_LINE, idLineText, LINE_HEIGHT, roomBelow, today } from './text'

export const LATER = '••••-••••' // the ID, which finishing the document settles (D22)

export interface Parts {
  /** Round all of it, in the column. */
  frame: Box
  /** The item's own rectangle, in the frame. */
  own: Box
  /** The line under it, in the frame. */
  line?: { box: Box; says: string; size: number }
}

/** Where the line under an item goes on the page as shown, in points. */
export function lineOf(rect: Rect, says: string, page: Size): Rect {
  // A point to spare, as it is cut off where it ends and browsers measure text a little differently than they draw it.
  const width = Math.max(rect.w, aspectOf(says) * LINE_HEIGHT * ID_LINE.size + 1)
  return lineUnder(rect, width, ID_LINE.height, page)
}

/** Where an item and the line under it go on screen, with its own rectangle at `rect` on the page as shown. */
export function layOut(content: Content, rect: Rect, page: ShownPage, signer: string): Parts {
  const scale = page.box.width / page.width
  const says = roomBelow(content) ? idLineText(signer, today(), LATER) : undefined
  const line = says ? lineOf(rect, says, page) : undefined
  const frame = line ? around(rect, line) : rect
  const inFrame = ({ x, y, w, h }: Rect): Box => ({
    left: (x - frame.x) * scale,
    top: (y - frame.y) * scale,
    width: w * scale,
    height: h * scale,
  })
  return {
    frame: toColumn(frame, page),
    own: inFrame(rect),
    line: line && says ? { box: inFrame(line), says, size: ID_LINE.size * scale } : undefined,
  }
}
