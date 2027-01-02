// The site's own settings (../wrangler.jsonc and public/) on Cloudflare's runtime, with a small stand-in for the build.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const HOST = 'http://127.0.0.1:8796'
const ROOT = join(import.meta.dirname, '../..')

test('each page is at its exact address with its headers, and nothing else is there', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'openink-site-'))
  const site = join(folder, 'site')
  cpSync(join(ROOT, 'public'), site, { recursive: true })
  for (const page of ['index', 'send']) writeFileSync(join(site, `${page}.html`), page)
  const wrangler = process.env.WRANGLER ?? join(import.meta.dirname, '../node_modules/wrangler/bin/wrangler.js')
  const args = ['dev', '--local', '--config', join(ROOT, 'wrangler.jsonc'), '--assets', site, '--port', '8796', '--inspector-port', '0', '--persist-to', join(folder, 'state')]
  const server = spawn(process.execPath, [wrangler, ...args], { env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let said = ''
  for (const stream of [server.stdout, server.stderr]) stream.on('data', (text) => (said += text))
  t.after(async () => {
    if (server.exitCode === null && server.kill()) await new Promise((done) => server.once('exit', done))
    rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
  })
  const get = (path: string) => fetch(HOST + path, { redirect: 'manual', signal: AbortSignal.timeout(2000) })
  for (let tries = 0; !(await get('/index.html').catch(() => undefined))?.ok; tries++) {
    assert.ok(tries < 40 && server.exitCode === null, said)
    await new Promise((done) => setTimeout(done, 500))
  }

  for (const [path, page] of [['/', 'index'], ['/?from=mail', 'index'], ['/index.html', 'index'], ['/send.html', 'send'], ['/send.html?code=1&state=2', 'send']]) {
    const answer = await get(path)
    assert.deepEqual([path, answer.status, await answer.text()], [path, 200, page])
    assert.match(answer.headers.get('Content-Type')!, /^text\/html/)
    assert.equal(answer.headers.get('Content-Security-Policy'), "frame-ancestors 'self'")
    assert.equal(answer.headers.get('Cache-Control'), 'public, max-age=0, must-revalidate, no-transform') // or Cloudflare adds its analytics
    assert.equal(answer.headers.get('Referrer-Policy'), 'no-referrer')
    assert.equal(answer.headers.get('Strict-Transport-Security'), 'max-age=31536000')
    assert.equal(answer.headers.get('X-Content-Type-Options'), 'nosniff')
  }
  for (const path of ['/send', '/nothing', '/_headers', '/_redirects']) assert.equal((await get(path)).status, 404, path)
})
