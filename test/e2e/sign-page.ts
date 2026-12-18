import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib'
import { createSelfSignedCertificate, createSessionId, normalizePdf, signPdf, type KeyType } from '../../src/lib/sign'

declare global {
  interface Window {
    signInPage(keyType: KeyType): Promise<{ pdf: number[]; signed: number[] }>
  }
}

// Everything happens in the page: the PDF, the certificate, a non-extractable copy of the key (D6), the signature.
window.signInPage = async (keyType) => {
  const doc = await PDFDocument.create()
  doc.addPage().drawText(`Signed in the browser with ${keyType}`, { font: await doc.embedFont(StandardFonts.Helvetica) })
  const pdf = await normalizePdf(await doc.save())
  const { certificate, keyPair } = await createSelfSignedCertificate({ name: 'Browser Signer', email: 'browser@example.com', keyType })
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)
  const algorithm = keyPair.privateKey.algorithm as RsaHashedImportParams | EcKeyImportParams
  const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, algorithm, false, ['sign'])
  const signed = await signPdf(pdf, { privateKey, certificateChain: [certificate], sessionId: createSessionId(), signingTime: new Date() })
  return { pdf: Array.from(pdf), signed: Array.from(signed) }
}
