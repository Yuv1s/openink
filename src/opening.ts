import { ownCertificate } from '@/certificate'
import { PagesError } from '@/lib/edit/editor'
import { partsOf, samePages } from '@/lib/edit/pages'
import { finish, type Removed } from '@/lib/export'
import type { Part } from '@/lib/export/assemble'
import { PhotoError } from '@/lib/ink'
import { openPdf, PdfError, type OpenPdf } from '@/lib/render'
import { createSessionId } from '@/lib/sign/session'
import type { Checked } from '@/lib/sign/verify'
import { addDocument, getDocument, getEdit, getSources, keepSigned, StoreError, type DocumentRecord, type PageRecord, type SignedCopy } from '@/lib/store'
import { askWriter, until } from '@/lib/writer'

const MAX_BYTES = 100 * 1024 * 1024 // as openPdf, checked before the file is read
const VERIFY_TIMEOUT_MS = 20_000

/** Why a document couldn't be opened, beyond what the PDF and the storage say. */
export class OpenError extends Error {
  readonly reason: 'not-pdf' | 'gone' | 'moved-on' | 'not-shown' | 'other-certificate'

  constructor(reason: OpenError['reason']) {
    super(`Can't open: ${reason}`)
    this.reason = reason
  }
}

/** Asks the person for the PDF's password; `wrong` when the last one didn't work. Undefined when they cancel. */
export type AskPassword = (wrong: boolean) => Promise<string | undefined>

export interface Opened {
  record: DocumentRecord
  pdf: OpenPdf
  /** It was imported just now. */
  isNew: boolean
  /** It took a password, so nothing readable from it may be stored (D32). */
  locked: boolean
}

// Passwords live in this page's memory only, never in storage, and are asked again after a reload (D32).
// shortcut: one password per document, as a document has one source until merging; key by source then.
const passwords = new Map<string, string>()
// Finished copies that aren't stored, as D32 or a full device won't have it: finishing again gives the same one.
const unkept = new Map<string, SignedCopy>()
// A PDF opened from a dropped file, handed to the viewer so it isn't opened twice.
const handed = new Map<string, Omit<Opened, 'record'>>()

/** Whether a drag holds files, rather than text or a link. */
export const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false

// Readers accept a header anywhere in the first 1024 bytes.
const looksLikePdf = async (file: File) => (await file.slice(0, 1024).text()).includes('%PDF-')

async function openWithPassword(bytes: Uint8Array, ask: AskPassword, password?: string, parts?: readonly Part[]) {
  for (;;) {
    try {
      return { pdf: await openPdf(bytes, { password, parts }), password }
    } catch (error) {
      if (!(error instanceof PdfError && (error.reason === 'needs-password' || error.reason === 'wrong-password'))) {
        throw error
      }
      password = await ask(error.reason === 'wrong-password')
      if (password === undefined) return undefined
    }
  }
}

/** Reads a dropped, chosen or pasted file, if it can be a PDF. */
async function bytesOf(file: File) {
  if (file.size > MAX_BYTES) throw new PdfError('too-large')
  if (!(await looksLikePdf(file))) throw new OpenError('not-pdf')
  return new Uint8Array(await file.arrayBuffer())
}

/** Checks the digital signatures in a file, which isn't kept. */
export async function verifyFile(file: File): Promise<Omit<Checked, 'problem'> & { problem?: Checked['problem'] | 'unfinished' }> {
  const verify = await bytesOf(file)
  const control = new AbortController()
  const timer = setTimeout(() => control.abort(new PdfError('timeout')), VERIFY_TIMEOUT_MS)
  try {
    return await askWriter({ verify }, control.signal)
  } catch {
    return { signatures: [], problem: 'unfinished' } // out of time or memory: that says nothing of the signatures
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Checks a dropped, chosen or pasted file, opens it and keeps it on this device. Returns the new document's id, or
 * undefined when the person cancelled the password.
 */
export async function importFile(file: File, ask: AskPassword): Promise<string | undefined> {
  const bytes = await bytesOf(file)
  const opened = await openWithPassword(bytes, ask)
  if (!opened) return undefined
  try {
    const id = await addDocument(file.name, bytes, opened.pdf.doc.numPages)
    if (opened.password !== undefined) passwords.set(id, opened.password)
    handed.set(id, { pdf: opened.pdf, isNew: true, locked: opened.password !== undefined })
    return id
  } catch (error) {
    await opened.pdf.close()
    throw error
  }
}

/** The file a document was made from, and what to take from it for these pages. */
async function sourceOf(id: string, pages: readonly PageRecord[]) {
  const [source] = await getSources(id)
  if (!source) throw new OpenError('gone')
  return { bytes: new Uint8Array(await source.bytes.arrayBuffer()), parts: partsOf(pages, source.pageCount) }
}

/** Opens a stored document that is open already, with these pages. */
export async function openPages(id: string, pages: readonly PageRecord[]): Promise<OpenPdf> {
  const { bytes, parts } = await sourceOf(id, pages)
  return openPdf(bytes, { password: passwords.get(id), parts })
}

/** Opens a stored document. Undefined when the person cancelled the password. */
export async function openDocument(id: string, ask: AskPassword): Promise<Opened | undefined> {
  const record = await getDocument(id)
  if (!record) throw new OpenError('gone')
  const ready = handed.get(id)
  handed.delete(id)
  if (ready) return { record, ...ready }
  const { bytes, parts } = await sourceOf(id, record.pages)
  const opened = await openWithPassword(bytes, ask, passwords.get(id), parts)
  if (!opened) return undefined
  if (opened.password !== undefined) passwords.set(id, opened.password)
  return { record, pdf: opened.pdf, isNew: false, locked: opened.password !== undefined }
}

/** What the finished copy of a document is called. */
export const signedName = (title: string) => `${title} - signed.pdf`

export interface FinishChoices {
  /** The name the line under a signature gives. */
  signer: string
  /** Makes text part of the page, not form fields (D15). */
  flatten: boolean
  /** Leaves in the files attached to the original (D34). */
  keepFiles: boolean
  /** Seals it with this device's certificate, which is made for this person if there is none yet. */
  seal?: { name: string; email: string; location: string }
}

export interface Finished {
  pdf: Blob
  removed: readonly Removed[]
  /** False when this device had no room to keep it too. */
  kept: boolean
}

const noSpace = (error: unknown) => error instanceof StoreError && error.reason === 'no-space'
const notShown = (error: unknown) => (error instanceof StoreError && error.reason === 'changed' ? new OpenError('not-shown') : error)

/**
 * Makes the finished copy of an open document from what is saved of it, and keeps it with the document (D11, D12). Only
 * at the revision and with the pages that are on the screen, as another tab can have saved more since (D63, D68).
 * Finishing again with nothing changed gives the same copy, not a second signature.
 */
export async function finishDocument(
  { id, pages }: DocumentRecord,
  { doc }: OpenPdf,
  revision: number,
  choices: FinishChoices,
  signal: AbortSignal,
): Promise<Finished> {
  const { signer, flatten, keepFiles, seal } = choices
  const [stored, edit, [source], certificate] = await until(
    signal,
    Promise.all([getDocument(id), getEdit(id), getSources(id), seal && ownCertificate(seal, signal)]),
  )
  if (!stored || !edit || !source) throw new OpenError('gone')
  if (edit.revision !== revision || !samePages(edit.pages, pages)) throw new OpenError('not-shown')
  // Made in another tab meanwhile, for someone else than the dialog says.
  if (seal && (certificate?.name !== seal.name || certificate.email !== seal.email)) throw new OpenError('other-certificate')
  const { items, pictures } = edit
  const made = { revision, signer, flatten, keepFiles, location: seal?.location ?? '', fingerprint: certificate?.fingerprint }
  const password = passwords.get(id)
  for (const signed of [stored.signed, unkept.get(id)]) {
    if (signed?.pdf && (Object.keys(made) as (keyof typeof made)[]).every((key) => signed[key] === made[key])) {
      return { pdf: signed.pdf, removed: signed.removed as Removed[], kept: signed === stored.signed || password !== undefined }
    }
  }

  const sessionId = createSessionId()
  const bytes = new Uint8Array(await source.bytes.arrayBuffer())
  const { pdf: written, removed } = await finish({
    doc,
    source: bytes,
    sourcePages: source.pageCount,
    password,
    pages,
    items,
    pictures,
    signer,
    sessionId,
    flatten,
    keepFiles,
    seal: seal && certificate && { certificate, location: seal.location },
    signal,
  })
  const pdf = new Blob([written as Uint8Array<ArrayBuffer>], { type: 'application/pdf' })
  const record = { ...made, sessionId, removed, createdAt: Date.now() }
  try {
    // The copy of a locked PDF has no password, so it is only handed over (D32).
    await keepSigned(id, password === undefined ? { ...record, pdf } : record, signal)
    if (password !== undefined) unkept.set(id, { ...record, pdf })
    return { pdf, removed, kept: true }
  } catch (error) {
    // Without room it is still finished. A document that changed meanwhile isn't what was signed.
    if (!noSpace(error)) throw notShown(error)
    await keepSigned(id, record, signal).catch((error: unknown) => {
      if (!noSpace(error)) throw notShown(error) // that it is signed may still fit
    })
    unkept.set(id, { ...record, pdf })
    return { pdf, removed, kept: false }
  }
}

/** Drops what this page holds for a document: its password, a finished copy that isn't stored, and the PDF an import opened that no viewer took. */
export function forget(id: string) {
  void handed.get(id)?.pdf.close()
  handed.delete(id)
  passwords.delete(id)
  unkept.delete(id)
}

/** Plain words for why something failed. Never the error's own message, which can quote the file. */
export function explain(error: unknown): string {
  if (error instanceof PagesError) {
    const { cause } = error
    if (cause instanceof StoreError) return explain(cause)
    return cause instanceof PdfError && cause.reason === 'broken'
      ? "OpenInk can't change the pages of this PDF that way, so it left them as they were."
      : "OpenInk couldn't change the pages just now, so it left them as they were. Try again."
  }
  const reason = error instanceof OpenError || error instanceof PdfError || error instanceof StoreError ? error.reason : ''
  switch (reason) {
    case 'not-pdf':
      return "That isn't a PDF."
    case 'gone':
      return "This document isn't on this device anymore."
    case 'moved-on':
      return 'This document changed in another tab. Look at it again below, then download it.'
    case 'not-shown':
      return 'This document changed in another tab. Go back to Home and open it again to see it as it is now, then finish.'
    case 'too-large':
      return 'This PDF is over 100 MB, the largest OpenInk can open.'
    case 'too-many-pages':
      return 'This PDF has more than 1,000 pages, the most OpenInk can open.'
    case 'picture-too-large':
      return 'A picture in this PDF is over 67 megapixels, the largest OpenInk can show.'
    case 'timeout':
      return 'This PDF took too long to open. It may be damaged.'
    case 'broken':
      return "This PDF is damaged, so it can't be opened."
    case 'renderer-failed':
      return 'This PDF stopped responding, so OpenInk closed it.'
    case 'no-space':
      return 'This device is out of space. Delete a document or free up some room, then try again.'
    case 'too-many':
      return 'There are already five saved, the most OpenInk keeps. Delete one to save another.'
    case 'unavailable':
      return "This browser won't let OpenInk keep files. Private windows often block it."
    case 'changed':
      return 'This document changed in another tab, so your last change here was left out.'
    case 'outdated':
      return 'OpenInk was updated in another tab. Reload this page to carry on.'
    default:
      return 'Something went wrong. Try again.'
  }
}

const PHOTO: Record<PhotoError['reason'], string> = {
  unreadable: "OpenInk can't read that picture. Try a PNG or a JPEG.",
  'too-large': 'That picture is too large. Try one under 50 megapixels.',
  'no-ink': "OpenInk couldn't find any ink in that picture. Try dark ink on plain white paper.",
}

/** The same for a picture a person chose. */
export const explainPhoto = (error: unknown) => PHOTO[error instanceof PhotoError ? error.reason : 'unreadable']
