import { writePdf, type Job, type Written } from './write'

// Writes one finished PDF away from the page, which a hostile source could otherwise freeze (D25). Why it failed stays
// here, as the reason can quote the file.
self.addEventListener('message', async ({ data }: MessageEvent<Job>) => {
  const written: Written | undefined = await writePdf(data).catch(() => undefined)
  self.postMessage(written, { transfer: written ? [written.pdf.buffer as ArrayBuffer] : [] })
})
