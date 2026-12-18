import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { checkSignedPdf, outDir } from '../helpers/pdftools'

for (const keyType of ['p-256', 'rsa-3072'] as const) {
  test(`signs in Chromium with ${keyType}`, async ({ page }) => {
    await page.goto('/test/e2e/sign.html')
    await page.waitForFunction(() => 'signInPage' in window)
    const { pdf, signed } = await page.evaluate((type) => window.signInPage(type), keyType)
    expect(signed.length).toBeGreaterThan(pdf.length)
    expect(signed.slice(0, pdf.length)).toEqual(pdf) // the original bytes, untouched
    mkdirSync(outDir, { recursive: true })
    const file = path.join(outDir, `browser-${keyType}.pdf`)
    writeFileSync(file, Uint8Array.from(signed))
    checkSignedPdf(file)
  })
}
