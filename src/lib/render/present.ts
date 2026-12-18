// The worker that puts the pages pdf.js's renderer worker drew on screen. A page canvas handed over here sends its
// frames to the compositor from this thread, so the main thread never copies a page's pixels to show it.

/** A page canvas arriving with its first bitmap, a later bitmap for it, or (neither) the page scrolled away. */
export interface PresentMessage {
  id: number
  canvas?: OffscreenCanvas
  bitmap?: ImageBitmap
}

const canvases = new Map<number, OffscreenCanvas>()

self.addEventListener('message', ({ data }: MessageEvent<PresentMessage>) => {
  const { id, canvas, bitmap } = data
  if (canvas) canvases.set(id, canvas)
  const target = canvases.get(id)!
  if (bitmap) {
    target.getContext('bitmaprenderer')!.transferFromImageBitmap(bitmap)
  } else {
    // A canvas's last frame stays in memory until the canvas is garbage-collected, which a long scroll puts off: a
    // blank 1x1 frame replaces it now. (At size 0 no frame is sent; a page-sized blank would cost as much as the page.)
    target.width = target.height = 1
    target.getContext('bitmaprenderer')!.transferFromImageBitmap(null)
    canvases.delete(id)
  }
})
