export { createSelfSignedCertificate, type KeyType, type SelfSignedCertificate } from './certificate'
export { loadPdf, normalizePdf, SAVE, signPdf, sweep, type SignPdfOptions } from './pdf'

/** A fresh 128-bit signing session ID (D22). */
export const createSessionId = () => crypto.getRandomValues(new Uint8Array(16))
