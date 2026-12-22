import { finish } from '@/lib/export'
import { openPdf, PdfError, type OpenPdf } from '@/lib/render'
import { addDocument, getDocument, getEdit, getSources, StoreError, type DocumentRecord } from '@/lib/store'

const MAX_BYTES = 100 * 1024 * 1024 // as openPdf, checked before the file is read

/** Why a document couldn't be opened, beyond what the PDF and the storage say. */
export class OpenError extends Error {
  readonly reason: 'not-pdf' | 'gone'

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
// A PDF opened from a dropped file, handed to the viewer so it isn't opened twice.
const handed = new Map<string, Omit<Opened, 'record'>>()

/** Whether a drag holds files, rather than text or a link. */
export const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false

// Readers accept a header anywhere in the first 1024 bytes.
const looksLikePdf = async (file: File) => (await file.slice(0, 1024).text()).includes('%PDF-')

async function openWithPassword(bytes: Uint8Array, ask: AskPassword, password?: string) {
  for (;;) {
    try {
      return { pdf: await openPdf(bytes, { password }), password }
    } catch (error) {
      if (!(error instanceof PdfError && (error.reason === 'needs-password' || error.reason === 'wrong-password'))) {
        throw error
      }
      password = await ask(error.reason === 'wrong-password')
      if (password === undefined) return undefined
    }
  }
}

/**
 * Checks a dropped, chosen or pasted file, opens it and keeps it on this device. Returns the new document's id, or
 * undefined when the person cancelled the password.
 */
export async function importFile(file: File, ask: AskPassword): Promise<string | undefined> {
  if (file.size > MAX_BYTES) throw new PdfError('too-large')
  if (!(await looksLikePdf(file))) throw new OpenError('not-pdf')
  const bytes = new Uint8Array(await file.arrayBuffer())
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

/** Opens a stored document. Undefined when the person cancelled the password. */
export async function openDocument(id: string, ask: AskPassword): Promise<Opened | undefined> {
  const record = await getDocument(id)
  if (!record) throw new OpenError('gone')
  const ready = handed.get(id)
  handed.delete(id)
  if (ready) return { record, ...ready }
  const [source] = await getSources(id)
  if (!source) throw new OpenError('gone')
  const bytes = new Uint8Array(await source.bytes.arrayBuffer())
  const opened = await openWithPassword(bytes, ask, passwords.get(id))
  if (!opened) return undefined
  if (opened.password !== undefined) passwords.set(id, opened.password)
  return { record, pdf: opened.pdf, isNew: false, locked: opened.password !== undefined }
}

/** Makes the finished copy of an open document, from what is saved of it. */
export async function finishDocument({ id, pages }: DocumentRecord, { doc }: OpenPdf, signer: string, signal: AbortSignal) {
  const [edit, [source]] = await Promise.all([getEdit(id), getSources(id)])
  if (!edit || !source) throw new OpenError('gone')
  const { items, pictures } = edit
  const bytes = new Uint8Array(await source.bytes.arrayBuffer())
  return finish({ doc, source: bytes, password: passwords.get(id), pages, items, pictures, signer, signal })
}

/** Drops what this page holds for a document: its password, and the PDF an import opened that no viewer took. */
export function forget(id: string) {
  void handed.get(id)?.pdf.close()
  handed.delete(id)
  passwords.delete(id)
}

/** Plain words for why something failed. Never the error's own message, which can quote the file. */
export function explain(error: unknown): string {
  const reason = error instanceof OpenError || error instanceof PdfError || error instanceof StoreError ? error.reason : ''
  switch (reason) {
    case 'not-pdf':
      return "That isn't a PDF."
    case 'gone':
      return "This document isn't on this device anymore."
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
