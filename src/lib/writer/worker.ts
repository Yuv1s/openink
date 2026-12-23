import { PictureTooLarge, readPdf, writePdf } from '../export/write'
import { signPdf } from '../sign/pdf'
import type { Answer, Job } from '.'

const finish = async ({ write, seal }: Extract<Job, { write: unknown }>) => {
  const written = await writePdf(write)
  return seal ? { ...written, pdf: await signPdf(written.pdf, seal) } : written
}

// Does one job with pdf-lib away from the page, which a hostile source could otherwise freeze (D25). Why it failed
// stays here, as the reason can quote the file: only what the person can act on is told.
self.addEventListener('message', async ({ data }: MessageEvent<Job>) => {
  try {
    const answer: Answer = 'write' in data ? await finish(data) : await readPdf(data.read, data.password)
    self.postMessage(answer, { transfer: [answer.pdf.buffer as ArrayBuffer] })
  } catch (error) {
    // pdf-lib has no class for them: none was given, or a wrong one.
    const locked = error instanceof Error && ['NEEDS PASSWORD', 'Password incorrect'].includes(error.message)
    const failed = locked ? 'password' : error instanceof PictureTooLarge ? 'picture-too-large' : 'unreadable'
    self.postMessage({ failed } satisfies Answer)
  }
})
