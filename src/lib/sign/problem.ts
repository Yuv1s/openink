/** Why a certificate file can't be used (D17). The UI chooses the words. */
export type CertificateProblem =
  | 'not-certificate'
  | 'wrong-password'
  | 'old-encryption'
  | 'no-key'
  | 'no-match'
  | 'unsupported-key'
  | 'weak-key'
  | 'weak-signature'
  | 'not-for-signing'
  | 'expired'
  | 'not-yet'

/** Apart from what reads the file, so that saying why doesn't load it. */
export class CertificateError extends Error {
  readonly reason: CertificateProblem
  /** When it ended or starts, for the reasons that are about that. */
  readonly when?: Date

  constructor(reason: CertificateProblem, options?: ErrorOptions & { when?: Date }) {
    super(`Can't use this certificate: ${reason}`, options)
    this.reason = reason
    this.when = options?.when
  }
}
