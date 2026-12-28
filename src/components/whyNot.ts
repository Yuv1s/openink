import { CertificateError } from '@/lib/sign/problem'
import { StoreError, type CertificateRecord } from '@/lib/store'
import { explain, OpenError } from '@/opening'

/** Why a signed copy couldn't be made, or a turn in a request, which can't go without a seal. */
export function whyNot(error: unknown, certificate?: CertificateRecord, turn = false) {
  if (error instanceof OpenError && error.reason === 'other-certificate' && certificate) {
    const { name, email } = certificate
    return `Another tab has just set up the seal for “${name}”${email && ` (${email})`}. If that's right, choose ${turn ? 'Finish' : 'Finish and download'} again.`
  }
  if (turn && error instanceof OpenError && error.reason === 'ended-certificate') return "Your certificate has ended, so it can't sign this. Import a new one or make one in Settings."
  if (error instanceof OpenError || error instanceof StoreError) return explain(error)
  if (error instanceof CertificateError) return "This certificate and its key don't belong together. Import your certificate again in Settings."
  return "OpenInk couldn't make the signed copy. Your document is still here and unchanged. Try again."
}
