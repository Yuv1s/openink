import { ArrowLeft, ArrowRight, FilePlus2, RotateCw, Trash2, type LucideIcon } from 'lucide-react'
import type { Editor } from '@/lib/edit/editor'
import { addBlank, deletePage, MOST_PAGES, movePage, turnPage } from '@/lib/edit/pages'
import type { PdfView } from '@/lib/render'
import type { PageRecord } from '@/lib/store'

export interface ForPage {
  view: PdfView
  editor: Editor
  pages: readonly PageRecord[]
  /** The page (1-based) they are for. */
  current: number
}

interface Tool {
  icon: LucideIcon
  label: string
  /** What is said once it is done. */
  done: string
  /** Gives whether it was done. Missing where there is nothing to do. */
  run?: () => Promise<boolean>
}

/** What can be done with a page, and by the keyboard too. */
export function toolsOf({ view, editor, pages, current: page }: ForPage): Record<'turn' | 'earlier' | 'later' | 'blank' | 'remove', Tool> {
  const { pageId } = pages[page - 1] ?? pages[pages.length - 1]
  const { arrange } = editor
  // As it is shown, like the page before it. One that isn't read yet is taken to be like page 1, as the view does.
  const size = () => view.paperOf(page - 1) ?? view.paperOf(0)!
  return {
    turn: { icon: RotateCw, label: `Turn page ${page}`, done: `Page ${page} turned.`, run: () => arrange(turnPage(pageId)) },
    earlier: {
      icon: ArrowLeft,
      label: `Move page ${page} earlier`,
      done: `Moved to page ${page - 1}.`,
      run: page > 1 ? () => arrange(movePage(pageId, page - 2)) : undefined,
    },
    later: {
      icon: ArrowRight,
      label: `Move page ${page} later`,
      done: `Moved to page ${page + 1}.`,
      run: page < pages.length ? () => arrange(movePage(pageId, page)) : undefined,
    },
    blank: {
      icon: FilePlus2,
      label: `Add a blank page after page ${page}`,
      done: `Blank page added as page ${page + 1}.`,
      run: pages.length < MOST_PAGES ? () => arrange(addBlank(pageId, size())) : undefined,
    },
    remove: {
      icon: Trash2,
      label: `Delete page ${page}`,
      done: `Page ${page} deleted. Undo brings it back.`,
      run: pages.length > 1 ? () => arrange(deletePage(pageId)) : undefined,
    },
  }
}
