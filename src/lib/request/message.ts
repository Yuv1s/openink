import { readable } from '../outside'
import type { Person } from './layer'

// What goes with a request to the person whose turn it is (BUILDPLAN §11). It leaves from their own mail or share sheet.

const isOther = (a: string, b: string) => a.trim().toLowerCase() !== b.trim().toLowerCase()
const named = ({ name, email }: Omit<Person, 'id'>) => `“${readable(name) || 'no name'}”${email && ` (${readable(email)})`}`
/** Whom a certificate names, where that isn't the person who was asked: whoever holds the file can sign as them. */
export function namedOtherwise(asked: Omit<Person, 'id'>, signer: Omit<Person, 'id'> | undefined) {
  if (!signer || !(isOther(asked.name, signer.name) || (asked.email && signer.email && isOther(asked.email, signer.email)))) return ''
  return `certificate says ${named(signer)}.`
}
/** Who signed each of two copies that went different ways, where both are known. */
export const bothNamed = ({ here, there }: Partial<Record<'here' | 'there', Omit<Person, 'id'>>>) =>
  here && there ? ` The signature in the link is by ${named(there)}, and the one here by ${named(here)}.` : ''

const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ' // without I, L, O and U, which are misread or misheard

/** The first 60 bits of the SHA-256 of a request as it was sent, for two people to compare. */
export async function codeOf(sent: Uint8Array<ArrayBuffer>) {
  const digest = new DataView(await crypto.subtle.digest('SHA-256', sent))
  const bits = digest.getBigUint64(0) >> 4n
  return Array.from({ length: 12 }, (_, at) => LETTERS[Number((bits >> BigInt(55 - at * 5)) & 31n)]).join('').replace(/.{4}(?=.)/g, '$&-')
}

/** Whether it is one address and nothing else: a comma, a space or a question mark would make a draft say more. */
export const isOneAddress = (email: string) => /^[a-z0-9.!#$%&'*+/=^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(email) && email.length <= 200

export interface Message {
  subject: string
  body: string
}

/** Windows opens no draft from a longer link than about this, and one letter can take 12 of it. */
export const MOST_OF_DRAFT = 2000
const [MOST_LETTERS, MOST_OF_LINK] = [60, 200]
function short(text: string) {
  const letters = [...text]
  let [fit, size] = [0, 0]
  while (fit < letters.length && fit < MOST_LETTERS && (size += encodeURIComponent(letters[fit]).length) <= MOST_OF_LINK) fit++
  return fit < letters.length ? `${letters.slice(0, fit - 1).join('')}…` : text
}

interface Asks {
  title: string
  sender: string
  to: string
  code: string
  /** Where OpenInk is. */
  app: string
  /** Opens it, so the PDF doesn't go along. */
  link?: string
  /** They were asked before. */
  again?: boolean
}

export const messageFor = ({ title, sender, to, code, app, link, again }: Asks): Message => ({
  subject: `${again ? 'Reminder, please sign' : 'Please sign'}: ${short(title)}`,
  body: `Hi ${short(to)},

${short(sender)} asks you to sign “${short(title)}”.

${
  link
    ? `1. Open this link:
${link}
2. Fill in the fields with your name.
3. Press Finish.

It's free and needs no account.`
    : `1. Save the attached PDF.
2. Go to ${app} and open the PDF there. It's free, needs no account, and your file isn't uploaded.
3. Fill in the fields with your name, then follow the steps OpenInk shows to send it on.`
}

Check code: ${code}
OpenInk shows the same code when you open the ${link ? 'link' : 'PDF'}. To be sure it's the right file, compare it with ${short(sender)} by phone.`,
})

/** What goes with a request that everyone has signed, back to who sent it. */
export const returnFor = ({ title, sender, code, app, link }: Omit<Asks, 'to'>): Message => ({
  subject: `Signed: ${short(title)}`,
  body: `Hi ${short(sender)},

Everyone has signed “${short(title)}”. ${
    link
      ? `This link opens the signed PDF:
${link}

Open it to see who signed it and when, and to save a copy.`
      : `The signed PDF is attached.

Open it at ${app} to see who signed it and when.`
  }

Check code: ${code}`,
})

/** What tells the sender that somebody won't sign. */
export const declineFor = ({ title, sender, from, reason }: { title: string; sender: string; from: string; reason: string }): Message => ({
  subject: `Not signed: ${short(title)}`,
  body: `Hi ${short(sender)},

I won't sign “${short(title)}”.${reason.trim() && `\n\nWhy: ${reason.trim()}`}

${short(from)}`,
})

/** A link that opens a draft. The address is left out unless it is one plain address, and all of it is encoded. */
export function draftOf({ subject, body }: Message, { email }: Pick<Person, 'email'>) {
  const to = isOneAddress(email) ? encodeURIComponent(email).replace('%40', '@') : ''
  return `mailto:${to}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body.replaceAll('\n', '\r\n'))}`
}
