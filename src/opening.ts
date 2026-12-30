import { hasEnded, ownCertificate, signingKeyOf } from '@/certificate'
import { PagesError, type Editor } from '@/lib/edit/editor'
import { isMissing, type Form } from '@/lib/edit/form'
import { MOST_PAGES, partsOf, samePages, sourcesOf } from '@/lib/edit/pages'
import { finish, type Removed } from '@/lib/export'
import { PhotoError } from '@/lib/ink'
import { openPdf, PdfError, type OpenPdf } from '@/lib/render'
import { askFor, goesBack, type AskProblem } from '@/lib/request/ask'
import type { Judged } from '@/lib/request/judge'
import type { Manifest, Person } from '@/lib/request/layer'
import { readable } from '@/lib/outside'
import { holdsRequest } from '@/lib/request/mark'
import { codeOf } from '@/lib/request/message'
import type { Signing } from '@/lib/request/sign'
import { createSessionId } from '@/lib/sign/session'
import type { Checked } from '@/lib/sign/verify'
import { addDocument, copyDocument, getCertificate, getDocument, getEdit, getRequest, getRequestOf, getSources, isGone, keepSigned, listLinks, noteLink, setSent, StoreError, takeRequest, type CertificateRecord, type DocumentRecord, type ListedRequest, type PageRecord, type RequestRecord, type SignedCopy, type SourceRecord } from '@/lib/store'
import { askWriter, until } from '@/lib/writer'
import { digestOf, follow, judge, recordOf, startsWith } from '@/requests'

const MAX_BYTES = 100 * 1024 * 1024 // as openPdf, checked before the file is read
const VERIFY_TIMEOUT_MS = 20_000

/** What a person agrees to as they finish. It goes into their turn of a request too. */
export const CONSENT = 'By finishing, you agree this is your legal electronic signature.'

/** Why a document couldn't be opened, beyond what the PDF and the storage say. */
export class OpenError extends Error {
  readonly reason: 'not-pdf' | 'gone' | 'moved-on' | 'not-shown' | 'form-unread' | 'other-certificate' | 'ended-certificate' | 'no-password' | 'too-large-together' | 'too-many-together' | 'second-copy' | 'twice' | 'template'
  /** The file it is about, where there could be doubt. */
  readonly file?: string

  constructor(reason: OpenError['reason'], file?: string) {
    super(`Can't open: ${reason}`)
    this.reason = reason
    this.file = file
  }
}

/**
 * Asks the person for the PDF's password; `wrong` when the last one didn't work, `file` where it could be one of more.
 * Undefined when they cancel.
 */
export type AskPassword = (wrong: boolean, file?: string) => Promise<string | undefined>

export interface Opened {
  record: DocumentRecord
  pdf: OpenPdf
  /** It was imported just now. */
  isNew: boolean
  /** One of its files took a password, so nothing readable from it may be stored (D32). */
  locked: boolean
}

// Passwords live in this page's memory only, never in storage, and are asked again after a reload (D32). By document,
// then by file.
const passwords = new Map<string, Map<string, string>>()
// Finished copies that aren't stored, as D32 or a full device won't have it: finishing again gives the same one. One of
// a request has that many `turns`, and may be in the links at these addresses.
const unkept = new Map<string, Partial<SignedCopy> & { pdf?: Blob; turns?: number; inLinks?: string[] }>()
// Of those, the turns in a request that the person has no file of yet, as this device had no room: leaving loses them.
const unsaved = new Set<string>()
const warn = (event: BeforeUnloadEvent) => {
  if (!isGone()) event.preventDefault()
}
function holdOn(id: string, has: boolean) {
  if (has) unsaved.add(id)
  else unsaved.delete(id)
  if (unsaved.size) window.addEventListener('beforeunload', warn)
  else window.removeEventListener('beforeunload', warn)
}
/** The person has the file of a request now, to send on, or the link at this address has what there was no room for here. */
export async function handedOver(id: string, address?: string) {
  holdOn(id, false)
  const loose = unkept.get(id)
  if (loose) return void (address && (loose.inLinks = [...(loose.inLinks ?? []), address]))
  const kept = await getRequestOf(id)
  if (kept?.here) await setSent(kept.id, kept.digest)
}

// A PDF opened from a dropped file, handed to the viewer so it isn't opened twice.
const handed = new Map<string, { pdf: OpenPdf; password?: string; turns?: number }>()

/** Whether a drag holds files, rather than text or a link. */
export const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false

// Readers accept a header anywhere in the first 1024 bytes.
const looksLikePdf = async (file: File) => (await file.slice(0, 1024).text()).includes('%PDF-')

interface OpenFile {
  id: string
  name: string
  pageCount: number
  pdf: Uint8Array<ArrayBuffer>
}

/** Opens these pages of these files, the base first. `known` learns the passwords that work. */
async function openWithPasswords(files: readonly OpenFile[], pages: readonly PageRecord[] | undefined, known: Map<string, string>, ask: AskPassword) {
  const tried = new Map(known)
  for (;;) {
    try {
      const sources = files.map(({ id, pdf }) => ({ pdf, password: tried.get(id) }))
      const opened = await openPdf(sources, { parts: pages && partsOf(pages, files) })
      for (const [id, password] of tried) known.set(id, password)
      return opened
    } catch (error) {
      if (!(error instanceof PdfError && (error.reason === 'needs-password' || error.reason === 'wrong-password'))) {
        throw error
      }
      const { id, name } = files[error.source]
      const password = await ask(error.reason === 'wrong-password', files.length > 1 ? name : undefined)
      if (password === undefined) return undefined
      tried.set(id, password)
    }
  }
}

const passwordsOf = (id: string) => {
  const known = passwords.get(id) ?? new Map<string, string>()
  passwords.set(id, known)
  return known
}

/** Reads a dropped, chosen or pasted file, if it can be a PDF. */
async function bytesOf(file: File) {
  if (file.size > MAX_BYTES) throw new PdfError('too-large')
  if (!(await looksLikePdf(file))) throw new OpenError('not-pdf')
  return new Uint8Array(await file.arrayBuffer())
}

/** What a file's signatures come to. */
export interface Verified extends Omit<Checked, 'problem' | 'asks'> {
  problem?: Checked['problem'] | 'unfinished'
  /** For one that asks people to sign: each person so far, and the file as they signed it. Or why that can't be said. */
  request?: { manifest: Manifest; turns: (Judged['turns'][number] & { pdf: Blob })[] } | 'changed' | 'unfinished'
}

/** Checks the digital signatures in a file, which isn't kept. */
export async function verifyFile(file: File): Promise<Verified> {
  const verify = await bytesOf(file)
  try {
    const { asks, ...checked } = await inTime((signal) => askWriter({ verify }, signal))
    // OpenInk writes it in plain bytes, so one written another way was saved by something else.
    if (!holdsRequest(verify)) return asks ? { ...checked, request: 'changed' } : checked
    const judged = await judge(verify).catch(() => 'unfinished' as const)
    if (!judged || judged === 'unfinished') return { ...checked, request: judged ?? 'changed' }
    const { manifest, turns } = judged
    return { ...checked, request: { manifest, turns: turns.map((turn) => ({ ...turn, pdf: asPdf(verify.subarray(0, turn.end)) })) } }
  } catch {
    return { signatures: [], problem: 'unfinished' } // out of time or memory: that says nothing of the signatures
  }
}

/** Does a job for as long as a person would wait. */
async function inTime<Result>(work: (signal: AbortSignal) => Promise<Result>) {
  const control = new AbortController()
  const timer = setTimeout(() => control.abort(new PdfError('timeout')), VERIFY_TIMEOUT_MS)
  try {
    return await work(control.signal)
  } finally {
    clearTimeout(timer)
  }
}

// The document that opened in place of an older file of it, until the next file.
let newerThan: string | undefined

/**
 * What was signed here in a document's request and there was no room for. It goes once the file that is kept has it, or
 * once that one went another way and the person has this one.
 */
async function looseOf(id: string, kept: Blob | undefined) {
  const loose = unkept.get(id)?.pdf
  if (!loose || !kept) return loose
  const [signed, stored] = await Promise.all([loose, kept].map(async (pdf) => new Uint8Array(await pdf.arrayBuffer())))
  if (signed.length > stored.length && startsWith(signed, stored)) return loose
  if (!startsWith(stored, signed) && unsaved.has(id)) return loose
  if (unkept.get(id)?.pdf !== loose) return looseOf(id, kept) // signed meanwhile
  unkept.delete(id)
  holdOn(id, false)
  return undefined
}
/** The newest file of a request, for the person to have. */
export async function newestOf({ documentId, pdf, turns }: RequestRecord) {
  const loose = await looseOf(documentId, pdf)
  return { pdf: loose ?? pdf, isSigned: !!loose || turns > 0 }
}

/** How many have signed what is here, also where there was no room for the last one. */
export const turnsHere = ({ documentId, turns }: Pick<ListedRequest, 'documentId' | 'turns'>) => Math.max(turns, unkept.get(documentId)?.turns ?? 0)

/** Whether what was signed in this document and there was no room for is in the link at this address. */
export const isLooseInLink = (id: string, address: string) => !!unkept.get(id)?.inLinks?.includes(address)

/** Follows a request that came back, also past a turn that there was no room for. */
export async function followHere(bytes: Uint8Array<ArrayBuffer>, judged: Judged) {
  const followed = await follow(bytes, judged, (id) => unkept.get(id)?.pdf)
  if (followed?.how === 'grew') await looseOf(followed.documentId, new Blob([bytes]))
  return followed
}

/**
 * Checks a dropped, chosen or pasted file, opens it and keeps it on this device. A request that is here already goes on
 * in its own document. Returns the document's id, or undefined when the person cancelled the password.
 */
export async function importFile(file: File, ask: AskPassword): Promise<string | undefined> {
  const bytes = await bytesOf(file)
  const known = new Map<string, string>()
  const pdf = await openWithPasswords([{ id: 'new', name: file.name, pageCount: 0, pdf: bytes }], undefined, known, ask)
  if (!pdf) return undefined
  // One that couldn't be checked now is a document like any other, and is checked again as it is shown.
  const judged = holdsRequest(bytes) ? await judge(bytes).catch(() => undefined) : undefined
  return takeIn(file.name, bytes, pdf, judged, known.get('new'))
}

/** The same for a request that came through a link, which is judged by then. */
export async function importRequest(bytes: Uint8Array<ArrayBuffer>, judged: Judged): Promise<string> {
  const id = await takeIn(`${judged.manifest.title}.pdf`, bytes, await openPdf([{ pdf: bytes }]), judged)
  newerThan = undefined // nobody chose an older file
  return id
}

/** Keeps a file that is open, or goes on in the document that has it already. */
async function takeIn(name: string, bytes: Uint8Array<ArrayBuffer>, pdf: OpenPdf, judged?: Judged, password?: string) {
  newerThan = undefined
  try {
    for (let times = 1; ; times++) {
      try {
        const followed = judged && (await followHere(bytes, judged))
        if (!followed) {
          const request = judged && (await recordOf(bytes, { manifest: judged.manifest, turns: judged.turns.length }, false))
          const id = await addDocument(name, bytes, pdf.doc.numPages, request)
          handed.set(id, { pdf, password, turns: judged?.turns.length })
          return id
        }
        const { documentId, how } = followed
        if (how === 'other') throw new OpenError('second-copy', name)
        if (how === 'older') newerThan = documentId
        await pdf.close()
        return documentId
      } catch (error) {
        // Another tab took one meanwhile, so this file is held against that one.
        if (!(judged && times < 5 && error instanceof StoreError && error.reason === 'changed')) throw error
      }
    }
  } catch (error) {
    await pdf.close()
    throw error
  }
}

/** The files these pages need, some maybe `unsaved`. */
async function neededFor({ id, baseId }: Pick<DocumentRecord, 'id' | 'baseId'>, pages: readonly PageRecord[], unsaved: readonly SourceRecord[]) {
  const stored = await getSources(id)
  if (!stored.length) throw new OpenError('gone')
  return sourcesOf(pages, [...stored, ...unsaved], baseId ?? stored[0].id)
}

async function filesOf(record: Pick<DocumentRecord, 'id' | 'baseId'>, pages: readonly PageRecord[], unsaved: readonly SourceRecord[] = []) {
  const needed = await neededFor(record, pages, unsaved)
  return Promise.all(needed.map(async ({ id, name, pageCount, bytes }): Promise<OpenFile> => ({ id, name, pageCount, pdf: new Uint8Array(await bytes.arrayBuffer()) })))
}

const isLocked = (id: string, files: readonly OpenFile[]) => files.some((file) => passwords.get(id)?.has(file.id))

/** Opens a stored document that is open already, with these pages, some maybe from files that aren't stored yet. */
export async function openPages(id: string, pages: readonly PageRecord[], unsaved: readonly SourceRecord[], ask: AskPassword) {
  const record = await getDocument(id)
  if (!record) throw new OpenError('gone')
  const files = await filesOf(record, pages, unsaved)
  const pdf = await openWithPasswords(files, pages, passwordsOf(id), ask)
  if (!pdf) throw new OpenError('no-password')
  return { pdf, locked: isLocked(id, files) }
}

/** A file to add to a document. */
export interface Added {
  file: SourceRecord
  /** What it has that won't come along. */
  loses: ('bookmarks' | 'files' | 'fields')[]
}

/** Checks a chosen file that is to be added to a document. Undefined when the person cancelled the password. */
export async function readAdded(id: string, chosen: File, editor: Pick<Editor, 'state' | 'unsavedFiles'>, ask: AskPassword): Promise<Added | undefined> {
  const bytes = await bytesOf(chosen)
  const record = await getDocument(id)
  if (!record) throw new OpenError('gone')
  const { pages } = editor.state.getState()
  const needed = await neededFor(record, pages, editor.unsavedFiles())
  if (needed.reduce((size, source) => size + source.bytes.size, bytes.length) > MAX_BYTES) throw new OpenError('too-large-together')
  const file = { id: crypto.randomUUID(), documentId: id, name: chosen.name, bytes: new Blob([bytes], { type: 'application/pdf' }) }
  const asking: AskPassword = (wrong) => ask(wrong, chosen.name)
  const pdf = await openWithPasswords([{ ...file, pageCount: 0, pdf: bytes }], undefined, passwordsOf(id), asking)
  if (!pdf) return undefined
  try {
    const { doc, files } = pdf
    if (pages.length + doc.numPages > MOST_PAGES) throw new OpenError('too-many-together')
    const [bookmarks, fields] = await Promise.all([doc.getOutline(), doc.getFieldObjects()])
    const loses: Added['loses'] = []
    if (bookmarks?.length) loses.push('bookmarks')
    if (files.length) loses.push('files')
    if (fields) loses.push('fields')
    return { file: { ...file, pageCount: doc.numPages }, loses }
  } finally {
    await pdf.close()
  }
}

/** A new document made of a template, whose people have their role and no name yet. */
export async function openTemplate(id: string): Promise<string> {
  const template = await getDocument(id)
  if (!template) throw new OpenError('gone')
  return copyDocument(id, { title: template.title, people: template.people?.map((person) => ({ ...person, name: '', role: person.name })) })
}

/** Opens a stored document. Undefined when the person cancelled the password. */
export async function openDocument(id: string, ask: AskPassword): Promise<Opened | undefined> {
  const record = await getDocument(id)
  if (!record) throw new OpenError('gone')
  if (record.template) throw new OpenError('template')
  const ready = handed.get(id)
  handed.delete(id)
  const known = passwordsOf(id)
  if (ready) {
    const [page] = record.pages
    if (ready.password !== undefined && 'sourceId' in page) known.set(page.sourceId, ready.password)
    return { record, pdf: ready.pdf, isNew: true, locked: ready.password !== undefined }
  }
  const files = await filesOf(record, record.pages)
  const pdf = await openWithPasswords(files, record.pages, known, ask)
  return pdf && { record, pdf, isNew: false, locked: isLocked(id, files) }
}

/** What the finished copy of a document is called. */
export const signedName = (title: string) => `${title} - signed.pdf`

export interface FinishChoices {
  /** The name the line under a signature gives. */
  signer: string
  /** Makes text and what was filled in part of the page, not form fields (D15, D70). */
  flatten: boolean
  /** Leaves in the files attached to the original (D34). */
  keepFiles: boolean
  /** Seals it with the certificate that has this fingerprint, or with one that is made for this person if there is none yet. */
  seal?: { location: string } & ({ fingerprint: string } | { name: string; email: string })
}

export interface Finished {
  pdf: Blob
  removed: readonly Removed[]
  /** False when this device had no room to keep it too. */
  kept: boolean
}

export const noSpace = (error: unknown) => error instanceof StoreError && error.reason === 'no-space'
const notShown = (error: unknown) => (error instanceof StoreError && error.reason === 'changed' ? new OpenError('not-shown') : error)

const isOf = ({ kind, name, email, fingerprint }: CertificateRecord, seal: NonNullable<FinishChoices['seal']>) =>
  'fingerprint' in seal ? fingerprint === seal.fingerprint : kind === 'self' && name === seal.name && email === seal.email

const chainOf = (certificate: CertificateRecord) => [certificate.certificate, ...(certificate.kind === 'imported' ? certificate.issuers : [])]

/** What is saved of an open document, only as it is on the screen: another tab can have saved more since (D63, D68). */
async function savedOf({ id, pages }: DocumentRecord, form: Form, revision: number) {
  const [stored, edit] = await Promise.all([getDocument(id), getEdit(id)])
  if (!stored || !edit) throw new OpenError('gone')
  if (edit.revision !== revision || !samePages(edit.pages, pages)) throw new OpenError('not-shown')
  if (isMissing(form, Object.keys(edit.formValues))) throw new OpenError('form-unread')
  return { stored, edit }
}

const withPasswords = (id: string, files: readonly OpenFile[]) => files.map((file) => ({ ...file, password: passwords.get(id)?.get(file.id) }))
export const asPdf = (bytes: Uint8Array) => new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' })

export interface Request {
  pdf: Blob
  removed: readonly Removed[]
  manifest: Manifest
  /** For the people to compare what they have. */
  code: string
}

/** Makes an open document into a request for the people on it to sign, or says what is in its way. */
export async function makeRequest(
  record: DocumentRecord,
  { doc, form }: OpenPdf,
  revision: number,
  { title, sender }: { title: string; sender: Omit<Person, 'id'> },
  signal: AbortSignal,
): Promise<Request | AskProblem> {
  const { id, pages } = record
  const { stored, edit } = await until(signal, savedOf(record, form, revision))
  const { items, pictures, formValues, people = [] } = edit
  const shown = await until(signal, Promise.all(pages.map((_, index) => doc.getPage(index + 1))))
  const boxes = shown.map(({ view, userUnit }, index) => ({ pageId: pages[index].pageId, box: { view, userUnit } }))
  const manifest = askFor({ title, sender, people, items, pages: boxes })
  if ('why' in manifest) return manifest
  const { pdf, removed } = await finish({
    doc,
    sources: withPasswords(id, await until(signal, filesOf(stored, pages))),
    pages,
    items,
    pictures,
    fields: form.fields,
    values: new Map(Object.entries(formValues)),
    signer: sender.name.trim(),
    sessionId: Uint8Array.from(manifest.id.match(/../g)!, (byte) => parseInt(byte, 16)), // so a line under a signature says which request
    flatten: true,
    keepFiles: false,
    request: manifest,
    signal,
  })
  return { pdf: asPdf(pdf), removed, manifest, code: await codeOf(pdf as Uint8Array<ArrayBuffer>) }
}

/**
 * Makes the finished copy of an open document from what is saved of it, and keeps it with the document (D11, D12).
 * Finishing again with nothing changed gives the same copy, not a second signature.
 */
export async function finishDocument(
  document: DocumentRecord,
  { doc, form, redraws }: OpenPdf,
  revision: number,
  choices: FinishChoices,
  signal: AbortSignal,
): Promise<Finished> {
  const { id, pages } = document
  const { signer, keepFiles, seal } = choices
  const flatten = choices.flatten || redraws // or each app would draw the text its own way (D60, D70)
  const { stored, edit } = await until(signal, savedOf(document, form, revision))
  const certificate = await until(signal, Promise.resolve(seal && ('fingerprint' in seal ? getCertificate() : ownCertificate(seal, signal))))
  // Changed in another tab meanwhile, so it isn't what the dialog says.
  const privateKey = certificate && signingKeyOf(certificate)
  if (seal && !(privateKey && isOf(certificate, seal))) throw new OpenError('other-certificate')
  if (certificate && hasEnded(certificate)) throw new OpenError('ended-certificate')
  const { items, pictures, formValues } = edit
  const made = { revision, signer, flatten, keepFiles, location: seal?.location ?? '', fingerprint: certificate?.fingerprint }
  const files = await until(signal, filesOf(stored, pages))
  const locked = isLocked(id, files)
  for (const signed of [stored.signed, unkept.get(id)]) {
    if (signed?.pdf && (Object.keys(made) as (keyof typeof made)[]).every((key) => signed[key] === made[key])) {
      return { pdf: signed.pdf, removed: signed.removed as Removed[], kept: signed === stored.signed || locked }
    }
  }

  const sessionId = createSessionId()
  const { pdf: written, removed } = await finish({
    doc,
    sources: withPasswords(id, files),
    pages,
    items,
    pictures,
    fields: form.fields,
    values: new Map(Object.entries(formValues)),
    signer,
    sessionId,
    flatten,
    keepFiles,
    seal: seal && privateKey && { privateKey, certificateChain: chainOf(certificate), location: seal.location },
    signal,
  })
  const pdf = asPdf(written)
  const record = { ...made, sessionId, removed, createdAt: Date.now() }
  try {
    // The copy of a locked PDF has no password, so it is only handed over (D32).
    await keepSigned(id, locked ? record : { ...record, pdf }, signal)
    if (locked) unkept.set(id, { ...record, pdf })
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

/** A document that asks people to sign, as it was judged (D76). */
export interface Asked extends Pick<Judged, 'manifest' | 'turns'> {
  id: string
  /** The very bytes that were judged, which are shown and signed. */
  bytes: Uint8Array<ArrayBuffer>
  /** For the people to compare what they have. */
  code: string
  /** The digest of the file that the next turn takes the place of here, if one is kept. */
  was?: string
  /** It was made or last signed on this device, or goes round by a link, so it goes on from here. */
  here: boolean
  /** When it was sent on from here. */
  sentAt?: number
  /** Everyone has signed, and it was sent back through the link from here. */
  isBack: boolean
  /** An older file of it was opened, and this is the one that was here. */
  isNewer: boolean
  /** This device had room for it. */
  kept: boolean
  /** It wasn't kept, and the file that is kept went another way. So nothing signed after this could be kept either. */
  isOther: boolean
}

/** A request couldn't be checked, which says nothing of the file. */
export class UncheckedError extends Error {
  /** A turn was signed here. Opened as any PDF, the document would be the one before it, and finishing that would replace it. */
  readonly signedHere: boolean

  constructor(signedHere: boolean) {
    super("The request couldn't be checked")
    this.signedHere = signedHere
  }
}

/**
 * The request in a stored document, if there is one. A 'changed' one isn't as OpenInk makes them, so it opens as any PDF
 * does, and is said to be so there. Throws when it couldn't be checked.
 */
export async function requestIn(id: string): Promise<Asked | 'changed' | undefined> {
  const [record, sources, known] = await Promise.all([getDocument(id), getSources(id), getRequestOf(id)])
  const base = sources.find((source) => source.id === record?.baseId) ?? sources.at(0)
  if (!record || !base) return undefined
  const came = new Uint8Array(await base.bytes.arrayBuffer())
  if (!holdsRequest(came)) return undefined
  const loose = await looseOf(id, known?.pdf)
  const signed = loose ?? known?.pdf ?? record.signed?.pdf
  const bytes = signed ? new Uint8Array(await signed.arrayBuffer()) : came
  if (!holdsRequest(bytes)) {
    if (loose || known) throw new UncheckedError(true) // as below
    return 'changed' // it was finished as any PDF is
  }
  const judged = await judge(bytes).catch(() => {
    throw new UncheckedError(!!signed)
  })
  if (!judged) {
    if (signed) throw new UncheckedError(true) // it was accepted once, so the document isn't opened without it
    return 'changed'
  }
  const { manifest, turns, sent } = judged
  const here = !!loose || (known?.here ?? !!signed)
  // One that went another way than the file that is kept never takes its place.
  const isOther = !!loose && !!known && !startsWith(bytes, new Uint8Array(await known.pdf.arrayBuffer()))
  let was = isOther ? undefined : known?.digest
  if (!known && !loose) {
    // It came when it couldn't be checked, or before OpenInk kept requests.
    await takeRequest({ ...(await recordOf(bytes, { manifest, turns: turns.length }, here)), documentId: id }, undefined).catch(() => {})
    const kept = await getRequest(manifest.id)
    if (kept && kept.documentId !== id) {
      const followed = await followHere(bytes, judged)
      throw new OpenError(followed?.how === 'other' ? 'second-copy' : 'twice')
    }
    was = kept && (await digestOf(bytes))
  }
  const isBack =
    turns.length === manifest.people.length &&
    (await listLinks(manifest.id)).some((link) => 'code' in link && (loose ? isLooseInLink(id, link.address) : Math.min(link.sent, link.due ?? 0) >= turns.length) && goesBack(link, manifest, turns.length))
  return { id, bytes, manifest, turns, code: await codeOf(bytes.subarray(0, sent)), was, here, sentAt: known?.sentAt, isBack, isNewer: newerThan === id, kept: !loose, isOther }
}

/** Opens what was judged, to be shown. */
export async function openRequest({ id, bytes, turns }: Asked): Promise<OpenPdf> {
  const ready = handed.get(id) // the import opened the same file
  handed.delete(id)
  if (ready && ready.turns === turns.length) return ready.pdf
  void ready?.pdf.close()
  return openPdf([{ pdf: bytes }])
}

/** Adds a person's turn to a request, and keeps the file with the document. */
export async function signRequest(
  { id, bytes, manifest, turns, was }: Asked,
  filled: Signing['turn']['filled'],
  seal: { fingerprint: string } | { name: string; email: string },
  signal: AbortSignal,
  back?: string,
): Promise<{ pdf: Blob; kept: boolean }> {
  const person = manifest.people[turns.length]
  const certificate = await until(signal, 'fingerprint' in seal ? getCertificate() : ownCertificate(seal, signal))
  const privateKey = certificate && signingKeyOf(certificate)
  if (!privateKey || !isOf(certificate, { ...seal, location: '' })) throw new OpenError('other-certificate')
  if (hasEnded(certificate)) throw new OpenError('ended-certificate')
  const turn = { personId: person.id, at: new Date(), consent: CONSENT, filled }
  const { pdf: written } = await askWriter({ turn: { pdf: bytes, turn, privateKey, certificateChain: chainOf(certificate) } }, signal)
  const pdf = asPdf(written)
  const request = await recordOf(written as Uint8Array<ArrayBuffer>, { manifest, turns: turns.length + 1 }, true)
  newerThan = undefined
  try {
    await takeRequest({ ...request, documentId: id }, was, signal, back)
    unkept.delete(id)
    holdOn(id, false)
    return { pdf, kept: true }
  } catch (error) {
    if (!noSpace(error)) throw notShown(error)
    unkept.set(id, { pdf, turns: turns.length + 1 })
    holdOn(id, true)
    if (back) await noteLink(back, { due: turns.length + 1 }).catch(() => {}) // there may be room for this much
    return { pdf, kept: false }
  }
}

/** Closes the PDF that an import opened, when no viewer takes it. */
export function letGo(id: string) {
  void handed.get(id)?.pdf.close()
  handed.delete(id)
}

/** Drops what this page holds for a document: its passwords, a finished copy that isn't stored, and the PDF an import opened that no viewer took. */
export function forget(id: string) {
  letGo(id)
  passwords.delete(id)
  unkept.delete(id)
  holdOn(id, false)
}

/** Plain words for why something failed. Never the error's own message, which can quote the file. */
export function explain(error: unknown): string {
  if (error instanceof PagesError) {
    const { cause } = error
    if (cause instanceof StoreError || cause instanceof OpenError) return explain(cause)
    return cause instanceof PdfError && cause.reason === 'broken'
      ? "OpenInk can't change the pages of this PDF that way, so it left them as they were."
      : "OpenInk couldn't change the pages just now, so it left them as they were. Try again."
  }
  const reason = error instanceof OpenError || error instanceof PdfError || error instanceof StoreError ? error.reason : ''
  switch (reason) {
    case 'second-copy': {
      const file = error instanceof OpenError && error.file
      return `${file ? `“${readable(file)}”` : 'This PDF'} is another copy of a PDF you already have here, signed separately. OpenInk kept the one it had, which is on Home. Ask the people who signed which copy counts.`
    }
    case 'twice':
      return 'You already have this PDF here as another document. Open that one from Home. You can delete this one.'
    case 'template':
      return 'This is a template. Go back to Home and choose it under Templates to use it.'
    case 'not-pdf':
      return "That isn't a PDF."
    case 'gone':
      return "This document isn't on this device anymore."
    case 'moved-on':
      return 'This document changed in another tab. Look at it again below, then download it.'
    case 'ended-certificate':
      return "Your certificate has ended, so it can't seal this. Import a new one in Settings, or finish without the seal."
    case 'not-shown':
      return 'This document changed in another tab. Go back to Home and open it again to see it as it is now, then finish.'
    case 'form-unread':
      return "OpenInk can't show everything you filled in on this form right now, so it can't make the signed copy. If you just added a PDF, undo that. Otherwise go back to Home, open the document again and finish."
    case 'no-password':
      return 'Those pages are from a PDF that needs its password, so OpenInk left the pages as they were.'
    case 'too-large-together':
      return 'Together these PDFs are over 100 MB, the most one document can hold.'
    case 'too-many-together':
      return 'With that PDF this document would have more than 1,000 pages, the most it can have.'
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
