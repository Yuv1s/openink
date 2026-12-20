import { useLayoutEffect, type RefObject } from 'react'

/** Gives the document the focus when something that holds it goes, so the keys don't stop working. */
export function useFocusBack(held: RefObject<HTMLElement | null>, scroller: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const element = held.current!
    const pages = scroller.current
    return () => {
      if (element.contains(document.activeElement)) pages?.focus({ preventScroll: true })
    }
  }, [held, scroller])
}
