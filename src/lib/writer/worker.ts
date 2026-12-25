import { PictureTooLarge, readPdf, writePdf } from '../export/write'
import { signPdf } from '../sign/pdf'
import { verifyPdf } from '../sign/verify'
import type { Answer, Job } from '.'

const answerTo = (job: Job) => ('write' in job ? finish(job) : 'verify' in job ? verifyPdf(job.verify) : readPdf(job.read, job.password, job.parts))

const finish = async ({ write, seal }: Extract<Job, { write: unknown }>) => {
  const written = await writePdf(write)
  return seal ? { ...written, pdf: await signPdf(written.pdf, seal) } : written
}

// Does one job away from the page, which a hostile source could otherwise freeze (D25). Why it failed
// stays here, as the reason can quote the file: only what the person can act on is told.
self.addEventListener('message', async ({ data }: MessageEvent<Job>) => {
  try {
    const answer: Answer = await answerTo(data)
    self.postMessage(answer, { transfer: 'pdf' in answer ? [answer.pdf.buffer as ArrayBuffer] : [] })
  } catch (error) {
    // pdf-lib has no class for them: none was given, or a wrong one.
    const locked = error instanceof Error && ['NEEDS PASSWORD', 'Password incorrect'].includes(error.message)
    const failed = locked ? 'password' : error instanceof PictureTooLarge ? 'picture-too-large' : 'unreadable'
    self.postMessage({ failed } satisfies Answer)
  }
})
