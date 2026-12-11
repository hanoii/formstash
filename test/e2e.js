// End-to-end check: fill a tricky form, reload, restore, compare.
// Run: npm test   (uses Playwright's Chromium; set CHROME to use another build)
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');

const PORT = 8765;
const ORIGIN = `http://localhost:${PORT}`;
let saves = 0;

const server = http.createServer((req, res) => {
  if (req.url === '/countries') return setTimeout(() => res.end(JSON.stringify(['AR', 'BR', 'UY'])), 400);
  if (req.url === '/save') {
    saves++;
    return res.end('ok');
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(fs.readFileSync(path.join(__dirname, 'fixture.html')));
});

// A copy of the extension with the test site granted at install, standing in
// for clicking "Enable on this site".
function extensionCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'formstash-ext-'));
  const src = path.join(__dirname, '..');
  for (const f of ['manifest.json', 'background.js', 'hook.js', 'lib.js', 'content.js', 'popup.html', 'popup.js']) {
    fs.copyFileSync(path.join(src, f), path.join(dir, f));
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json')));
  manifest.host_permissions = [ORIGIN + '/*'];
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return dir;
}

(async () => {
  await new Promise((r) => server.listen(PORT, r));
  const ext = extensionCopy();
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'formstash-profile-')), {
    executablePath: process.env.CHROME || undefined,
    headless: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  try {
    if (!ctx.serviceWorkers().length) await ctx.waitForEvent('serviceworker');
    await new Promise((r) => setTimeout(r, 500));
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(ORIGIN);
    await page.waitForTimeout(500);

    await page.fill('#name', 'Ada Lovelace');
    await page.locator('input[name=email]').nth(0).fill('a@example.com');
    await page.locator('input[name=email]').nth(1).fill('b@example.com');
    await page.fill('#pw', 'secret');
    await page.fill('#cardNumber', '4111111111111111');
    await page.check('#terms');
    await page.check('input[value=boleto]');
    await page.click('#inc');
    await page.click('#inc');
    await page.click('#next');
    await page.waitForSelector('#country3 option[value=BR]', { state: 'attached' });
    for (const i of [1, 2, 3]) await page.fill('#rowName' + i, 'Person ' + i);
    await page.selectOption('#country2', 'BR');
    await page.click('#rich');
    await page.keyboard.type('Hello rich');
    await page.setInputFiles('#doc', { name: 'passport.txt', mimeType: 'text/plain', buffer: Buffer.from('PASSPORT') });
    await page.click('#save');
    await page.waitForTimeout(2500);

    await page.reload();
    await page.getByRole('button', { name: 'Restore' }).click({ timeout: 5000 });
    // "Save" sent our data last time: restore must stop there and ask.
    await page.getByRole('button', { name: 'Continue' }).click({ timeout: 20000 });
    await page.getByText(/Restore finished/).waitFor({ timeout: 20000 });

    const got = await page.evaluate(() => ({
      name: document.querySelector('#name').value,
      emails: [...document.querySelectorAll('input[name=email]')].map((e) => e.value),
      pw: document.querySelector('#pw').value,
      card: document.querySelector('#cardNumber').value,
      terms: document.querySelector('#terms').checked,
      pay: document.querySelector('input[name=pay]:checked').value,
      qty: document.querySelector('#qty').textContent,
      rows: [1, 2, 3].map((i) => document.querySelector('#rowName' + i)?.value),
      country2: document.querySelector('#country2')?.value,
      rich: document.querySelector('#rich').innerText,
      file: [...document.querySelector('#doc').files].map((f) => f.name + ':' + f.size),
    }));
    assert.deepEqual(got, {
      name: 'Ada Lovelace',
      emails: ['a@example.com', 'b@example.com'],
      pw: '', // never stored
      card: '', // never stored
      terms: true,
      pay: 'boleto',
      qty: '3', // replayed the local "+" clicks
      rows: ['Person 1', 'Person 2', 'Person 3'],
      country2: 'BR', // waited for options loaded by POST
      rich: 'Hello rich',
      file: ['passport.txt:8'],
    });
    assert.equal(saves, 1, 'restore must not resend the Save click');
    console.log('ok: form restored, Save not resent');
  } finally {
    await ctx.close();
    server.close();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
