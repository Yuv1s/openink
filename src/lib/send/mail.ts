import { isOneAddress } from '../request/message'

// One message, with one PDF or a link, given to Gmail or Outlook (BUILDPLAN §11, Phase 7). Only send.html may reach them (D90).

export interface Mail {
  to: string
  subject: string
  body: string
  /** The PDF's file name. */
  name?: string
  /** Not with a link, which opens it. */
  pdf?: Uint8Array<ArrayBuffer>
}

export const SERVICES = {
  // Gmail's address for bigger ones gives an answer no page may read, so nobody could be told it went (D94). This one is
  // reported to stop at 5 MB, and a file takes 83% more room in it than on disk.
  gmail: { name: 'Gmail', most: 2_700_000 },
  // Bigger needs leave to read and change the person's mail as well.
  outlook: { name: 'Outlook', most: 2_900_000 },
}
export type Service = keyof typeof SERVICES

/** How long a message may take to go, in milliseconds. After that it's stopped, so it can't still go out once the person tries again. */
export const LONGEST = 10 * 60_000

/**
 * sent: the service took it, which isn't proof that it arrived. refused: it didn't go.
 * unclear: it may have gone, so trying again could send it twice (D93).
 */
export type Outcome = 'sent' | 'refused' | 'unclear'

function base64(bytes: Uint8Array) {
  const pieces: string[] = []
  // In thirds of a piece, so each one ends on a whole group and they can be joined; a call takes only so many letters.
  for (let at = 0; at < bytes.length; at += 0x6000) pieces.push(btoa(String.fromCharCode(...bytes.subarray(at, at + 0x6000))))
  return pieces.join('')
}
const utf8 = (text: string) => new TextEncoder().encode(text)
const lines = (encoded: string) => encoded.replace(/.{76}(?=.)/g, '$&\r\n')

/** Any text as a header can hold it, in words of at most 75 letters that never split one of its own (RFC 2047). */
function words(text: string) {
  const all: string[] = []
  let word = ''
  for (const letter of text) {
    if (utf8(word + letter).length > 45) {
      all.push(word)
      word = ''
    }
    word += letter
  }
  return [...all, word].map((part) => `=?UTF-8?B?${base64(utf8(part))}?=`).join('\r\n ')
}

/** The whole message as mail is written (RFC 5322). Who it's from is left to Gmail. */
export function asMime({ to, subject, body, name = '', pdf }: Mail) {
  if (!isOneAddress(to)) throw new Error('Not one address')
  const head = [`To: ${to}`, `Subject: ${words(subject)}`, 'MIME-Version: 1.0']
  const text = ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', lines(base64(utf8(body.replace(/\r?\n/g, '\r\n'))))]
  if (!pdf) return utf8([...head, ...text, ''].join('\r\n'))
  const boundary = `openink-${crypto.randomUUID()}`
  const encoded = Array.from(utf8(name), (byte) => `%${byte.toString(16).padStart(2, '0')}`)
  // In pieces, as a line has a limit (RFC 2231).
  const pieces = Array.from({ length: Math.ceil(encoded.length / 20) }, (_, at) => ` filename*${at}*=${at ? '' : "UTF-8''"}${encoded.slice(at * 20, at * 20 + 20).join('')}`)
  return utf8(
    [
      ...head,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      ...text,
      `--${boundary}`,
      'Content-Type: application/pdf',
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment;\r\n${pieces.join(';\r\n')}`,
      '',
      lines(base64(pdf)),
      `--${boundary}--`,
      '',
    ].join('\r\n'),
  )
}

const asRaw = (mail: Mail) => JSON.stringify({ raw: base64(asMime(mail)).replaceAll('+', '-').replaceAll('/', '_') })

const asGraph = ({ to, subject, body, name, pdf }: Mail) =>
  JSON.stringify({
    message: {
      subject,
      body: { contentType: 'Text', content: body },
      toRecipients: [{ emailAddress: { address: to } }],
      ...(pdf && { attachments: [{ '@odata.type': '#microsoft.graph.fileAttachment', name, contentType: 'application/pdf', contentBytes: base64(pdf) }] }),
    },
  })

/** Sends it once. Never tries again. */
export async function sendIt(service: Service, token: string, mail: Mail, fetches: typeof fetch = fetch): Promise<Outcome> {
  if (!isOneAddress(mail.to)) throw new Error('Not one address')
  if (mail.pdf && mail.pdf.length > SERVICES[service].most) throw new Error('Too big')
  const [url, body] =
    service === 'gmail'
      ? ['https://gmail.googleapis.com/gmail/v1/users/me/messages/send', asRaw(mail)]
      : ['https://graph.microsoft.com/v1.0/me/sendMail', asGraph(mail)]
  try {
    const { ok, status } = await fetches(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: AbortSignal.timeout(LONGEST),
    })
    if (ok) return 'sent'
    return status >= 400 && status < 500 && status !== 408 ? 'refused' : 'unclear'
  } catch {
    return 'unclear'
  }
}
