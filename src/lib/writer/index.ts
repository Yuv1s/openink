import type { Part } from '../export/assemble'
import type { Job as Writing, Read, Source, Written } from '../export/write'
import type { Judged } from '../request/judge'
import type { Signing } from '../request/sign'
import type { SignPdfOptions } from '../sign/pdf'
import type { Checked } from '../sign/verify'
import { until } from './until'
import workerUrl from './worker?worker&url'

export { until }

interface Reading {
  read: readonly Source[]
  /** What the pages are, unless they are the first file's as they came. */
  parts?: readonly Part[]
}

/** Reads a document into the one form that is shown and signed (D58), writes the finished copy and seals it, adds a person's turn to a request, judges one, or checks signatures. */
export type Job = Reading | { write: Writing; seal?: SignPdfOptions } | { turn: Signing } | { judge: Uint8Array } | { verify: Uint8Array }
type Done = Read | Written | Checked | { judged?: Judged } | { pdf: Uint8Array }
export type Answer = Done | { failed: WriterError['reason']; source?: number }

/** Why the writer couldn't do a job, as far as the file is to blame. `unfinished` says nothing of a request that was to be judged. */
export class WriterError extends Error {
  readonly reason: 'password' | 'picture-too-large' | 'unreadable' | 'unfinished'
  /** Which file (0-based) the password is for. */
  readonly source: number

  constructor(reason: WriterError['reason'], source = 0) {
    super(`The writer failed: ${reason}`)
    this.reason = reason
    this.source = source
  }
}

const scripts = new Map<string, Promise<Blob>>()

// D30: a worker started from a blob: URL inherits the page's CSP, which a worker started from its own URL would not.
export function workerScript(url: string): Promise<Blob> {
  let script = scripts.get(url)
  if (!script) {
    script = fetch(url).then(async (response) => {
      if (!response.ok) throw new Error(`The PDF worker could not be loaded (HTTP ${response.status})`)
      return new Blob([await response.arrayBuffer()], { type: 'text/javascript' })
    })
    script.catch(() => scripts.delete(url)) // so the next open tries again
    scripts.set(url, script)
  }
  return script
}

export const writerScript = () => workerScript(workerUrl)

/** Does a job in a worker of its own, ended whatever happens (D25). */
export async function askWriter(job: Reading, signal: AbortSignal): Promise<Read>
export async function askWriter(job: { write: Writing; seal?: SignPdfOptions }, signal: AbortSignal): Promise<Written>
export async function askWriter(job: { turn: Signing }, signal: AbortSignal): Promise<{ pdf: Uint8Array }>
export async function askWriter(job: { judge: Uint8Array }, signal: AbortSignal): Promise<{ judged?: Judged }>
export async function askWriter(job: { verify: Uint8Array }, signal: AbortSignal): Promise<Checked>
export async function askWriter(job: Job, signal: AbortSignal): Promise<Done> {
  const url = URL.createObjectURL(await until(signal, writerScript()))
  let worker: Worker | undefined
  try {
    signal.throwIfAborted()
    const writer = (worker = new Worker(url, { type: 'module' }))
    const answer = new Promise<Done>((resolve, reject) => {
      writer.addEventListener('error', () => reject(new Error('The writer stopped')))
      writer.addEventListener('message', ({ data }: MessageEvent<Answer>) =>
        'failed' in data ? reject(new WriterError(data.failed, data.source)) : resolve(data),
      )
      writer.postMessage(job)
    })
    return await until(signal, answer)
  } finally {
    worker?.terminate()
    URL.revokeObjectURL(url)
  }
}
