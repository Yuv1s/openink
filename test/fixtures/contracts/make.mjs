// Prints src/*.html to PDFs, and notes in answers.json where each [data-spot] is. Run: node test/fixtures/contracts/make.mjs
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert';
import { chromium } from '@playwright/test';

const root = fileURLToPath(new URL('.', import.meta.url));
const answers = {}, problems = [];
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 1200 }, deviceScaleFactor: 1.25 });
  await page.emulateMedia({ media: 'print' });
  for (const file of readdirSync(root + 'src').filter((f) => f.endsWith('.html')).sort()) {
    const name = file.replace('.html', '.pdf');
    await page.goto(pathToFileURL(root + 'src/' + file).href);
    const r = await page.evaluate(() => {
      const bad = [], spots = [];
      const secs = [...document.querySelectorAll('section.page')];
      secs.forEach((s, i) => {
        const o = s.getBoundingClientRect(), pad = parseFloat(getComputedStyle(s).paddingRight);
        const foot = s.querySelector('.foot,.ft,.ini');
        let low = 0;
        for (const el of s.querySelectorAll('*')) {
          const b = el.getBoundingClientRect();
          if (b.right > o.right - pad + 1 && !el.closest('.hd,.pn,.foot')) bad.push(`p${i} past right margin: ${el.tagName} ${el.textContent.slice(0, 30)}`);
          if (!el.closest('.foot,.ft,.ini,.pn,.hd')) low = Math.max(low, b.bottom - o.top);
        }
        const limit = foot ? foot.getBoundingClientRect().top - o.top - 4 : o.height - 36;
        if (low > limit) bad.push(`p${i} content too low: ${low.toFixed(0)} > ${limit.toFixed(0)}`);
        for (const el of s.querySelectorAll('[data-spot]')) {
          const b = el.getBoundingClientRect();
          const n = (v) => Math.round(v * 75) / 100;
          spots.push({ page: i, type: el.dataset.spot, x: n(b.left - o.left), y: n(b.top - o.top), w: n(b.width), h: n(b.height) });
        }
      });
      return { bad, spots, pages: secs.length };
    });
    problems.push(...r.bad.map((b) => `${file}: ${b}`));
    answers[name] = r.spots;
    await page.pdf({ path: root + name, preferCSSPageSize: true, printBackground: true, tagged: false });
    const pdf = readFileSync(root + name);
    const count = (pdf.toString('latin1').match(/\/Type\s*\/Page(?![a-zA-Z])/g) || []).length;
    assert.equal(count, r.pages, `${name}: ${count} PDF pages, ${r.pages} sections`);
    if (pdf.length >= 150 * 1024) problems.push(`${name}: ${pdf.length} bytes`);
    const types = {};
    for (const s of r.spots) types[s.type] = (types[s.type] || 0) + 1;
    console.log(name, r.pages + 'p', (pdf.length / 1024).toFixed(0) + 'KB', JSON.stringify(types));
  }
} finally {
  await browser.close();
}
writeFileSync(root + 'answers.json', `{\n${Object.entries(answers).map(([name, spots]) => `"${name}": [\n${spots.map((s) => '  ' + JSON.stringify(s)).join(',\n')}${spots.length ? '\n' : ''}]`).join(',\n')}\n}\n`);
console.log(problems.length ? problems.join('\n') : 'no layout problems');
