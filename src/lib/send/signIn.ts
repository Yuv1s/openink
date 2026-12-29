import type { Service } from './mail'

// Leave to send one message, asked for on Google's or Microsoft's own page (D91). Both can only send, never read.

export interface Clients {
  gmail: string
  outlook: string
}

/** What send.html keeps while the person is at the sign-in page. */
export interface Asked {
  service: Service
  /** Names the message, for the window that has it. */
  id: string
  state: string
  /** Proves to Microsoft that whoever trades the code in is who asked for it (PKCE). */
  verifier: string
}

const GMAIL = 'https://www.googleapis.com/auth/gmail.send'
const OUTLOOK = 'https://graph.microsoft.com/Mail.Send'
const MICROSOFT = 'https://login.microsoftonline.com/common/oauth2/v2.0'

const url64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
const random = () => url64(crypto.getRandomValues(new Uint8Array(32)))

export const ask = (service: Service, id: string): Asked => ({ service, id, state: random(), verifier: random() })

/** Where the person says yes. It names OpenInk and nothing about the document or the people. */
export async function signInUrl({ service, state, verifier }: Asked, clients: Clients, back: string) {
  const common = { client_id: clients[service], redirect_uri: back, state, prompt: 'select_account' }
  if (service === 'gmail') return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ ...common, response_type: 'token', scope: GMAIL })}`
  const challenge = url64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  return `${MICROSOFT}/authorize?${new URLSearchParams({
    ...common,
    response_type: 'code',
    response_mode: 'fragment',
    scope: OUTLOOK,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })}`
}

/** stopped: the person said no. failed: it can't be told apart from a fault, and nothing was sent either way. */
export type Leave = { token: string } | 'stopped' | 'failed'

/** The token that the answer after the # gives, once it is known to be the answer to what was asked here. */
export async function leaveFrom(hash: string, asked: Asked, clients: Clients, back: string, fetches: typeof fetch = fetch): Promise<Leave> {
  const answer = new URLSearchParams(hash.replace(/^#/, ''))
  if (answer.get('state') !== asked.state) return 'failed'
  if (answer.has('error')) return answer.get('error') === 'access_denied' ? 'stopped' : 'failed'
  if (asked.service === 'gmail') return usable(answer.get('access_token'), answer.get('scope'), GMAIL)
  const code = answer.get('code')
  if (!code) return 'failed'
  try {
    const response = await fetches(`${MICROSOFT}/token`, {
      method: 'POST',
      body: new URLSearchParams({ client_id: clients.outlook, grant_type: 'authorization_code', code, redirect_uri: back, code_verifier: asked.verifier, scope: OUTLOOK }),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) return 'failed'
    const { access_token, scope } = (await response.json()) as { access_token?: unknown; scope?: unknown }
    return usable(access_token, scope, OUTLOOK)
  } catch {
    return 'failed'
  }
}

/** Microsoft may name the scope without its address in front, and in other letter case. */
function usable(token: unknown, scope: unknown, wanted: string): Leave {
  const short = (name: string) => name.toLowerCase().replace('https://graph.microsoft.com/', '')
  const given = typeof scope === 'string' && scope.split(' ').some((name) => short(name) === short(wanted))
  return typeof token === 'string' && /^[\x21-\x7e]+$/.test(token) && given ? { token } : 'failed'
}
