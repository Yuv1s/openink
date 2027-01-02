// Puts the site up at openinkapp.com: the build that GitHub tested and scanned for the newest commit on main, and never
// one made on this machine, whose .env.local may hold what isn't to go live yet (D104). Needs gh and wrangler signed in.
//
//   node tools/put-up-site.mjs            (add --dry-run to put nothing up)
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'

const HOME = 'https://openinkapp.com'
const LINKS = 'https://openink-links.openink-app.workers.dev'
const SITE = 'test/out/site' // where wrangler.jsonc looks
const ask = (tool, ...args) => execFileSync(tool, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
const stop = (why) => {
  console.error(why)
  process.exit(1)
}

const options = process.argv.slice(2)
// wrangler's own could name another folder, and so another build.
if (options.some((option) => option !== '--dry-run')) stop('This takes --dry-run and nothing else.')
const isReal = !options.length

const main = () => ask('git', 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0]
const newest = main()
if (!newest) stop('GitHub has no main to put up.')
if (isReal) {
  // The settings come from this folder, so they have to be that commit's too.
  if (ask('git', 'rev-parse', 'HEAD').trim() !== newest || ask('git', 'status', '--porcelain', '--', 'wrangler.jsonc', 'tools')) stop("This folder isn't at the newest commit on main, or its settings are changed.")
  const { headers } = await fetch(`${LINKS}/v1/envelope`, { method: 'OPTIONS', headers: { Origin: HOME } })
  if (headers.get('Access-Control-Allow-Origin') !== HOME) stop(`The link server doesn't answer ${HOME} yet. Put it up first, from server/.`)
}
const passed = JSON.parse(ask('gh', 'run', 'list', '--workflow', 'ci.yml', '--branch', 'main', '--event', 'push', '--status', 'success', '--commit', newest, '--limit', '1', '--json', 'databaseId'))
if (!passed.length) stop(`The checks have not passed for ${newest}, so there is nothing to put up.`)

const clear = () => [SITE, `${SITE}-packed`].forEach((folder) => rmSync(folder, { recursive: true, force: true }))
clear()
process.on('exit', clear) // however it ends, so no old build is left for wrangler to find
mkdirSync(SITE, { recursive: true })
ask('gh', 'run', 'download', String(passed[0].databaseId), '--name', 'github-pages', '--dir', `${SITE}-packed`)
ask('tar', '-xf', `${SITE}-packed/artifact.tar`, '-C', SITE)
if (main() !== newest) stop('main has moved on since. Run this again once its checks have passed.')

const wrangler = process.env.WRANGLER ?? 'server/node_modules/wrangler/bin/wrangler.js'
execFileSync(process.execPath, [wrangler, 'deploy', '--config', 'wrangler.jsonc', ...options], { stdio: 'inherit' })

if (isReal) {
  // A page that Cloudflare changes on its way fails the offline copy's hash, and then nothing works offline (src/sw.ts).
  // It changes some only for a browser: its analytics were in every page of the first release, and a plain request didn't show it.
  const AS_A_BROWSER = { Accept: 'text/html,*/*;q=0.8', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36' }
  const isUp = async (page) => {
    const answer = await fetch(`${HOME}/${page}`, { cache: 'no-store', redirect: 'manual', headers: AS_A_BROWSER }).catch(() => undefined)
    return !!answer?.ok && Buffer.from(await answer.arrayBuffer()).equals(readFileSync(`${SITE}/${page || 'index.html'}`))
  }
  for (const page of ['', 'index.html', 'send.html', 'courier.html', 'privacy.html', 'sw.js']) {
    for (let tries = 0; !(await isUp(page)); tries++) {
      if (tries === 30) stop(`${HOME}/${page} isn't the file that was put up. Look at what Cloudflare changes on this domain.`)
      await new Promise((done) => setTimeout(done, 10_000)) // the first time, its certificate takes minutes
    }
  }
  const plain = await fetch(HOME.replace('https', 'http'), { redirect: 'manual' })
  if (!plain.headers.get('Location')?.startsWith(`${HOME}/`)) stop('It is up, but http:// stays http://. Turn on Always Use HTTPS for this domain in Cloudflare.')
}
console.log(`${isReal ? 'Up' : 'Would be up'}: ${newest}.`)
