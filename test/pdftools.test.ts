import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { outDir, repoRoot, resolveTool } from './helpers/pdftools'

const exe = process.platform === 'win32' ? 'fake-pdftool.exe' : 'fake-pdftool'
const inside = path.join(outDir, 'planted')
const outside = mkdtempSync(path.join(tmpdir(), 'openink-tools-'))
const link = path.join(outside, 'link') // outside by its spelling, the repository once followed
mkdirSync(inside, { recursive: true })
for (const dir of [repoRoot, inside, outside]) writeFileSync(path.join(dir, exe), '')
symlinkSync(inside, link, 'junction') // a junction on Windows, which needs no privilege; a symlink elsewhere
afterAll(() => {
  rmSync(path.join(repoRoot, exe), { force: true })
  rmSync(inside, { recursive: true })
  rmSync(outside, { recursive: true })
})

it('never resolves a tool inside the repository, even through a link, nor from a relative PATH entry', () => {
  const searchPath = [repoRoot, inside, link, '.', 'test/out/planted', outside].join(path.delimiter)
  expect(resolveTool('fake-pdftool', searchPath)).toBe(realpathSync(path.join(outside, exe)))
  expect(resolveTool('fake-pdftool', [repoRoot, inside, link, '.', ''].join(path.delimiter))).toBeUndefined()
})
