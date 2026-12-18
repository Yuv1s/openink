// Remakes the D4 fixtures. From the repository root: node test/fixtures/encrypted/make.ts
// It saves an unencrypted base with pdf-lib, then encrypts it with qpdf 11 (from PATH or the openink-pdftools image):
//   qpdf --allow-weak-crypto --encrypt openink-user openink-owner 128 --use-aes=n -- base.pdf rc4-128.pdf
//   qpdf --encrypt openink-user openink-owner 128 --use-aes=y -- base.pdf aes-128.pdf
//   qpdf --encrypt openink-user openink-owner 256 -- base.pdf aes-256.pdf
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib'
import { outDir, repoRoot, runPdfTool } from '../../helpers/pdftools.ts'

const doc = await PDFDocument.create()
doc.setTitle('Encrypted fixture')
doc.addPage([595, 842]).drawText('Encrypted fixture', {
  x: 72,
  y: 760,
  size: 20,
  font: await doc.embedFont(StandardFonts.Helvetica),
})
mkdirSync(outDir, { recursive: true })
const base = path.join(outDir, 'encrypted-base.pdf')
writeFileSync(base, await doc.save({ useObjectStreams: false }))

const passwords = ['openink-user', 'openink-owner']
const schemes: Record<string, string[]> = {
  'rc4-128': ['--allow-weak-crypto', '--encrypt', ...passwords, '128', '--use-aes=n', '--'],
  'aes-128': ['--encrypt', ...passwords, '128', '--use-aes=y', '--'],
  'aes-256': ['--encrypt', ...passwords, '256', '--'],
}
for (const [name, args] of Object.entries(schemes)) {
  const out = path.join(repoRoot, 'test', 'fixtures', 'encrypted', `${name}.pdf`)
  const { status, stderr } = runPdfTool('qpdf', [...args, base, out])
  if (status !== 0) throw new Error(`qpdf could not make ${name}.pdf: ${stderr}`)
}
