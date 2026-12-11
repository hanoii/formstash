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
  for (const f of ['manifest.json', 'background.js', 'icons.js', 'hook.js', 'lib.js', 'content.js', 'popup.html', 'popup.js', 'ui.js', 'ui.css', 'manage.html', 'manage.js']) {
    fs.copyFileSync(path.join(src, f), path.join(dir, f));
  }
  fs.cpSync(path.join(src, 'icons'), path.join(dir, 'icons'), { recursive: true });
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
    await page.fill('#when', '24/01/2027');
    await page.fill('input.filter', 'Arg');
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
      when: document.querySelector('#when').value,
      calendarOpen: !document.querySelector('#cal').hidden,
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
      when: '24/01/2027',
      calendarOpen: false, // restore leaves each field with Tab
    });
    assert.equal(saves, 1, 'restore must not resend the Save click');
    console.log('ok: form restored, Save not resent');

    // The icon shows formstash recording in this tab.
    const sw = ctx.serviceWorkers()[0];
    const tabId = await sw.evaluate(async (o) => (await chrome.tabs.query({ url: o + '/*' }))[0].id, ORIGIN);
    const iconState = () => sw.evaluate((id) => tabState.get(id), tabId);
    assert.equal(await iconState(), 'on');
    console.log('ok: icon shows recording');

    // Locking the session being recorded freezes it; typing goes to a copy.
    const sessions = () =>
      sw.evaluate(async () => {
        const all = await chrome.storage.local.get(null);
        return Object.entries(all).filter(([k]) => k.startsWith('fs:s:')).map(([, s]) => s);
      });
    const typedFilter = (await sessions()).some((x) => Object.values(x.values).some((v) => v.v === 'Arg'));
    assert.ok(!typedFilter, "a widget's filter box is not saved");
    const live = (await sessions()).sort((a, b) => b.updated - a.updated)[0];
    await sw.evaluate((id) => chrome.storage.local.set({ ['fs:m:' + id]: { locked: true } }), live.id);
    await page.fill('#name', 'Changed after lock');
    await page.waitForTimeout(1500);
    const after = await sessions();
    assert.equal(after.find((s) => s.id === live.id).values['id:name'].v, 'Ada Lovelace');
    const copy = after.find((s) => s.copyOf === live.id);
    assert.ok(copy, 'a copy was made');
    assert.equal(copy.values['id:name'].v, 'Changed after lock');
    console.log('ok: locked session frozen, edits went to a copy');

    // Popup: bookmark and name, the locked session can't be deleted, delete asks first.
    const extId = new URL(sw.url()).host;
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${extId}/popup.html?tab=${tabId}`);
    const lockedItem = popup.locator('li.locked');
    await lockedItem.waitFor();
    assert.ok(await lockedItem.getByRole('button', { name: 'Delete' }).isDisabled());
    await lockedItem.getByTitle('Bookmark: keep it and give it a name').click();
    await popup.getByPlaceholder('Name this bookmark').fill('TPA trip');
    await popup.waitForTimeout(500);
    await popup.reload();
    await popup.getByRole('heading', { name: 'Bookmarked' }).waitFor();
    assert.equal(await popup.locator('li.locked input.name').inputValue(), 'TPA trip');
    const loose = popup.locator('li:not(.locked)').first();
    await loose.getByRole('button', { name: 'Delete' }).click();
    await loose.getByText('Delete this session?').waitFor();
    await popup.screenshot({ path: path.join(os.tmpdir(), 'formstash-popup.png') });
    const count = (await sessions()).length;
    await loose.getByRole('button', { name: 'Cancel' }).click();
    assert.equal((await sessions()).length, count, 'cancel keeps it');
    await loose.getByRole('button', { name: 'Delete' }).click();
    await loose.getByRole('button', { name: 'Delete' }).click(); // the confirm button
    await popup.waitForTimeout(300);
    assert.equal((await sessions()).length, count - 1, 'confirm deletes it');
    console.log('ok: popup bookmark, lock and delete confirmation');

    // The banner offers every session for the page; pick the bookmark, which
    // is not the newest once something more is typed.
    await page.fill('#name', 'Newest');
    await page.waitForTimeout(1500);
    await page.reload();
    const pick = page.getByLabel('Session to restore');
    await pick.waitFor({ timeout: 5000 });
    const bookmark = await pick.locator('option', { hasText: 'TPA trip' }).getAttribute('value');
    assert.notEqual(await pick.inputValue(), bookmark, 'the newest is preselected');
    await page.screenshot({ path: path.join(os.tmpdir(), 'formstash-banner.png') });
    await pick.selectOption(bookmark);
    await page.getByRole('button', { name: 'Restore' }).click();
    await page.getByText(/Restore finished/).waitFor({ timeout: 20000 });
    assert.equal(await page.inputValue('#name'), 'Ada Lovelace');
    console.log('ok: banner restores the chosen session');

    // Delete all: asks first, keeps bookmarked and locked sessions.
    await page.waitForTimeout(1500); // let the restored page save its session
    const all = await sessions();
    const keepLocked = all.find((s) => s.id !== live.id);
    await sw.evaluate((id) => chrome.storage.local.set({ ['fs:m:' + id]: { locked: true } }), keepLocked.id);
    await popup.reload();
    await popup.getByRole('button', { name: 'Delete all' }).click();
    await popup.getByText(/Delete \d+ sessions?\? Bookmarked and locked ones stay\./).waitFor();
    await popup.screenshot({ path: path.join(os.tmpdir(), 'formstash-delete-all.png') });
    await popup.getByRole('button', { name: 'Cancel' }).click();
    assert.equal((await sessions()).length, all.length, 'cancel keeps them');
    await popup.getByRole('button', { name: 'Delete all' }).click();
    await popup.locator('h2.bar').getByRole('button', { name: 'Delete', exact: true }).click();
    await popup.waitForTimeout(300);
    const left = (await sessions()).map((s) => s.id).sort();
    assert.deepEqual(left, [live.id, keepLocked.id].sort(), 'only the bookmark and the locked one stay');
    console.log('ok: delete all keeps bookmarked and locked sessions');

    // Pause: nothing is saved, restoring still works, Resume saves the page.
    await popup.reload();
    await popup.getByRole('button', { name: 'Pause' }).click();
    await popup.getByText('Paused on this site').waitFor();
    assert.ok(!(await popup.locator('h2').allInnerTexts()).some((h) => /false/.test(h)), 'no stray "false" in headings');
    await popup.screenshot({ path: path.join(os.tmpdir(), 'formstash-paused.png') });
    await page.waitForTimeout(300);
    assert.equal(await iconState(), 'paused');
    const before = JSON.stringify(await sessions());
    await page.fill('#name', 'While paused');
    await page.waitForTimeout(1500);
    await page.reload();
    await page.getByRole('button', { name: 'Restore' }).click({ timeout: 5000 });
    await page.getByText(/Restore finished/).waitFor({ timeout: 20000 });
    await page.waitForTimeout(1500);
    assert.equal(JSON.stringify(await sessions()), before, 'nothing saved while paused');
    assert.equal(await iconState(), 'paused', 'still paused after a reload');
    await popup.reload();
    await popup.getByRole('button', { name: 'Resume' }).click();
    await page.waitForTimeout(1500);
    assert.equal(await iconState(), 'on');
    assert.equal((await sessions()).length, JSON.parse(before).length + 1, 'resuming saves the page');
    console.log('ok: pause saves nothing, restore still works, resume saves');

    // Sessions page: every site, fields readable, open the page and restore.
    await sw.evaluate(() =>
      chrome.storage.local.set({
        'fs:s:other': {
          id: 'other', origin: 'https://example.org', path: '/form', url: 'https://example.org/form', title: 'Other',
          started: 1, updated: 1, events: [{ t: 'set', k: 'name:q:0', v: { v: 'elsewhere' } }, { t: 'click', d: { text: 'Pay' }, sends: 'looks like a final action' }], values: { 'name:q:0': { v: 'elsewhere' } },
        },
      }),
    );
    await popup.reload();
    await popup.getByRole('button', { name: 'All saved sessions' }).waitFor();
    const manage = await ctx.newPage();
    await manage.goto(`chrome-extension://${extId}/manage.html`);
    const here = manage.locator('section', { hasText: 'localhost:8765' });
    const other = manage.locator('section', { hasText: 'example.org' });
    await here.waitFor();
    assert.equal(await here.locator('li').count(), (await sessions()).length - 1);
    assert.ok(await other.getByText('Not enabled').isVisible());
    assert.equal(await other.getByRole('button', { name: 'Open and restore' }).count(), 0, 'disabled site: no restore');
    assert.ok(await other.getByRole('button', { name: 'Enable' }).isVisible());
    await other.getByText('Fields and steps').click();
    assert.equal(await other.locator('td').first().innerText(), 'elsewhere');
    assert.equal(await other.locator('ol li').innerText(), 'Click “Pay” · sent data: restore asks first');
    const trip = here.locator('li', { has: manage.locator('input.name') });
    await trip.getByText('Fields and steps').click();
    const row = (label) => trip.locator('tr', { has: manage.getByText(label, { exact: true }) }).locator('td').innerText();
    assert.equal(await row('Name'), 'Ada Lovelace');
    assert.equal(await row('Email 2'), 'b@example.com');
    assert.equal(await row('pay'), 'boleto');
    assert.equal(await row('rowName #3'), 'Person 3');
    assert.deepEqual(await trip.locator('ol li').allInnerTexts(), ['Click “+”', 'Click “+”', 'Click “Next”']);
    await manage.screenshot({ path: path.join(os.tmpdir(), 'formstash-manage.png'), fullPage: true });
    const [opened] = await Promise.all([ctx.waitForEvent('page'), trip.getByRole('button', { name: 'Open and restore' }).click()]);
    await opened.getByText(/Restore finished/).waitFor({ timeout: 20000 });
    assert.equal(await opened.inputValue('#name'), 'Ada Lovelace');
    console.log('ok: sessions page lists every site and opens and restores');

    // A page held by a dialog can't answer: the popup and the page still show.
    opened.on('dialog', () => {}); // leave it open
    opened.evaluate(() => alert('held')).catch(() => {});
    await opened.waitForTimeout(300);
    await manage.reload();
    await manage.locator('section').first().waitFor({ timeout: 5000 });
    const held = await sw.evaluate(async (o) => (await chrome.tabs.query({ url: o + '/*' })).at(-1).id, ORIGIN);
    await popup.goto(`chrome-extension://${extId}/popup.html?tab=${held}`);
    await popup.locator('li').first().waitFor({ timeout: 5000 });
    console.log('ok: a page held by a dialog does not block the popup or the sessions page');

    // Turned off and on again, formstash comes back to tabs already open.
    const extensions = await ctx.newPage();
    await extensions.goto('chrome://extensions');
    const toggle = extensions.locator('extensions-item #enableToggle').first();
    await toggle.click();
    await extensions.waitForTimeout(500);
    const restarted = ctx.waitForEvent('serviceworker');
    await toggle.click();
    const sw2 = await restarted;
    await page.waitForTimeout(3000);
    const back = await sw2.evaluate((id) => chrome.tabs.sendMessage(id, { fs: 'ping' }, { frameId: 0 }).catch((e) => e.message), tabId);
    assert.equal(back?.ok, true, 'formstash runs again in the open tab');
    console.log('ok: turned off and on, formstash returns to open tabs');
  } finally {
    await ctx.close();
    server.close();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
