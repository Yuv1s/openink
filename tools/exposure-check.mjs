// Fails if the production build hands a browser something it should not: source maps, secrets,
// .env values, private paths or addresses, debug calls, HTML comments, inline scripts, or a page
// whose content security policy is missing or differs from D13/D30. Adapted from Trawl's check.
//
//   pnpm build && node tools/exposure-check.mjs
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { parseEnv } from 'node:util'

const BUILD = process.argv[2] ?? 'dist'
const TEXT = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.txt', '.md'])

const SECRETS = [
  ['an AWS key', /AKIA[0-9A-Z]{16}/],
  ['a GitHub token', /gh[pousr]_[A-Za-z0-9]{36}/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['an API key', /\bsk-[A-Za-z0-9_-]{32,}/],
  ['a Slack token', /xox[baprs]-[A-Za-z0-9-]{20,}/],
  ['a Google client secret', /GOCSPX-[A-Za-z0-9_-]{20,}/],
  ['a Microsoft client secret', /[\w~.-]{3}\dQ~[\w~.-]{31,34}/],
]

const PRIVATE = [
  ['a Windows user path', /[A-Za-z]:\\\\?Users\\\\?[A-Za-z0-9._-]+/],
  ['a home directory', /\/(?:home|Users)\/[a-z0-9._-]+\/[A-Za-z.]/],
  ['a path on the build machine', /\bnode_modules[\\/]|\b[A-Za-z]:[\\/]+(?:[\w.@+-]+[\\/]+)+[\w.@+-]+/],
  ['an email address', /[A-Za-z0-9._%+-]+@(?:gmail|outlook|hotmail|yahoo|proton)\.[a-z]+/],
  ['an internal doc name', /\b(?:BUILDPLAN|DECISIONS)\.md\b/],
]

const DEBUG = [
  ['a debugger statement', /\bdebugger;/],
  // Minified output normalises most spellings; this also covers brackets and optional chaining.
  ['a console debug call', /\bconsole\s*(?:\??\.\s*(?:log|debug|info|trace|dir)\b|(?:\?\.)?\s*\[\s*['"`](?:log|debug|info|trace|dir)['"`])/],
]

// Every directive the policy must carry and the only values each may hold (D13, D30). This is
// kept apart from vite.config.ts on purpose: widening the policy there must fail here until reviewed.
const POLICY = {
  'default-src': ["'self'"],
  'script-src': ["'self'", "'wasm-unsafe-eval'"],
  'worker-src': ["'self'", 'blob:'],
  'connect-src': ["'self'"],
  'img-src': ["'self'", 'blob:', 'data:'],
  'font-src': ["'self'"],
  'style-src': ["'self'", "'unsafe-inline'"],
  'manifest-src': ["'self'"],
  'object-src': ["'none'"],
  'base-uri': ["'none'"],
  'form-action': ["'none'"],
}
// Only the sending page may reach anything else, and it opens no PDFs (D90).
const SENDING = { ...POLICY, 'connect-src': ['https://gmail.googleapis.com', 'https://graph.microsoft.com', 'https://login.microsoftonline.com'] }
// The courier reaches the link server and nothing else, and runs one script (D97). Its address is pinned here once there is one.
const COURIER = {
  'default-src': ["'none'"],
  'script-src': ["'self'"],
  'connect-src': [/^https:\/\/[a-z\d-]+\.[a-z\d-]+\.workers\.dev$/],
  'object-src': ["'none'"],
  'base-uri': ["'none'"],
  'form-action': ["'none'"],
}
const policyOf = (path) => ({ 'send.html': SENDING, 'courier.html': COURIER })[relative(BUILD, path)] ?? POLICY

const decode = (s) =>
  s.replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

function policyProblems(html, policy) {
  const tags = [...html.matchAll(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/gi)]
  if (tags.length !== 1) return [`${tags.length} content security policies, not one`]

  const problems = []
  // A meta policy only covers what comes after it, so it must open the head.
  if (!/^\s*<!doctype html>\s*<html\b[^>]*>\s*<head\b[^>]*>\s*$/i.test(html.slice(0, tags[0].index))) {
    problems.push('something ahead of the policy in the head')
  }

  const directives = new Map()
  for (const directive of decode(tags[0][1]).split(';')) {
    // On ASCII spaces only, as browsers do: after any other, they don't know the directive and drop it.
    const [name, ...values] = directive.split(/[\t\n\f\r ]+/).filter(Boolean)
    if (!name) continue
    // A browser keeps the first of a repeated directive, so a later one proves nothing.
    if (directives.has(name)) problems.push(`a policy repeating ${name}`)
    else directives.set(name, values)
  }
  for (const name of directives.keys()) {
    if (!(name in policy)) problems.push(`a policy with ${name}, which is not expected`)
  }
  for (const [name, allowed] of Object.entries(policy)) {
    const values = directives.get(name) ?? []
    if (values.length === 0) problems.push(`a policy with no ${name}`)
    const isAllowed = (value) => allowed.some((one) => (one instanceof RegExp ? one.test(value) : one === value))
    if (values.some((value) => !isAllowed(value))) problems.push(`a policy allowing ${values.join(' ')} in ${name}`)
    if (allowed.length === 1 && values.length > 1) problems.push(`a policy with more than one value in ${name}`)
  }

  // The policy carries no hashes, so no inline script may exist at all.
  for (const script of html.matchAll(/<script\b([^>]*)>/gi)) {
    if (!/\bsrc\s*=/i.test(script[1])) problems.push('an inline script')
  }
  return problems
}

// Values from any .env file beside the build, parsed with dotenv rules as Vite reads them,
// so a secret pasted into config can't ship.
const envValues = readdirSync('.')
  .filter((name) => /^\.env/.test(name) && statSync(name).isFile())
  .flatMap((name) => Object.values(parseEnv(readFileSync(name, 'utf8'))))
  .filter((value) => value.length >= 8)

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* files(path)
    else yield path
  }
}

if (!existsSync(BUILD)) {
  console.error(`No ${BUILD} folder. Run pnpm build first.`)
  process.exit(1)
}

const problems = []
const report = (path, what) => problems.push(`${relative(BUILD, path)}: ${what}`)
let checked = 0

for (const path of files(BUILD)) {
  checked += 1
  const extension = extname(path).toLowerCase()
  if (extension === '.map') report(path, 'a source map')
  if (/(^|[\\/])\.env/.test(path)) report(path, 'an env file')

  const raw = readFileSync(path)
  const isText = TEXT.has(extension)
  const text = raw.toString(isText ? 'utf8' : 'latin1')
  for (const [what, shape] of [...SECRETS, ...PRIVATE]) if (shape.test(text)) report(path, what)
  for (const value of envValues) if (raw.includes(value)) report(path, 'a value from .env')
  // Binary files are read for secrets and private values only.
  if (!isText) continue

  if (text.includes('sourceMappingURL')) report(path, 'a source map reference')
  for (const [what, shape] of DEBUG) if (shape.test(text)) report(path, what)
  if (extension === '.html') {
    // Any opener counts: browsers also close comments with --!> and at end of file.
    if (text.includes('<!--')) report(path, 'an HTML comment')
    for (const problem of policyProblems(text, policyOf(path))) report(path, problem)
  }
}

if (checked === 0) {
  console.error(`Nothing in ${BUILD} to check. Run pnpm build first.`)
  process.exit(1)
}

if (problems.length > 0) {
  console.error(`The build exposes ${problems.length} thing(s) it should not:`)
  for (const problem of problems) console.error(`  ${problem}`)
  process.exit(1)
}

console.log(`Checked ${checked} files. Nothing exposed.`)
