import { PictureTooLarge, readPdf, SourceLocked, writePdf } from '../export/write'
import { judgeRequest } from '../request/judge'
import { signTurn } from '../request/sign'
import { signPdf } from '../sign/pdf'
import { Unclear } from '../sign/strict'
import { verifyPdf } from '../sign/verify'
import type { Answer, Job } from '.'

const answerTo = async (job: Job) => {
  if ('write' in job) return finish(job)
  if ('turn' in job) return signTurn(job.turn)
  if ('judge' in job) return { judged: await judgeRequest(job.judge) }
  if ('verify' in job) return verifyPdf(job.verify)
  return readPdf(job.read, job.parts)
}

const finish = async ({ write, seal }: Extract<Job, { write: unknown }>) => {
  const written = await writePdf(write)
  const pdf = seal ? await signPdf(written.pdf, seal) : written.pdf
  if (write.request) await judgeRequest(pdf) // what the first person couldn't sign is never sent
  return { ...written, pdf }
}

// Does one job away from the page, which a hostile source could otherwise freeze (D25). Why it failed
// stays here, as the reason can quote the file: only what the person can act on is told.
self.addEventListener('message', async ({ data }: MessageEvent<Job>) => {
  try {
    const answer: Answer = await answerTo(data)
    self.postMessage(answer, { transfer: 'pdf' in answer ? [answer.pdf.buffer as ArrayBuffer] : [] })
  } catch (error) {
    const answer: Answer =
      error instanceof SourceLocked
        ? { failed: 'password', source: error.source }
        : // Only what the judge refused says something of a request. Running out of memory, say, doesn't.
          { failed: error instanceof PictureTooLarge ? 'picture-too-large' : 'judge' in data && !(error instanceof Unclear) ? 'unfinished' : 'unreadable' }
    self.postMessage(answer)
  }
})
