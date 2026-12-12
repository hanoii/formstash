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
// Two more sites formstash may run on but that are not enabled, for the
// suggest mode (standing in for "all sites").
const OTHER = `http://127.0.0.1:${PORT}`;
const THIRD = `http://localhost:${PORT + 1}`;
let saves = 0;

const server = http.createServer((req, res) => {
  if (req.url === '/countries') return setTimeout(() => res.end(JSON.stringify(['AR', 'BR', 'UY'])), 400);
  if (req.url === '/validate' || req.url === '/api') return setTimeout(() => res.end('{}'), 300);
  if (req.url.startsWith('/check')) return res.end('{}');
  // A page still loading: its end comes 2 seconds later.
  if (req.url === '/loading') {
    res.write('<!doctype html><title>loading</title><body>start');
    return setTimeout(() => res.end('<p>end</p>'), 2000);
  }
  if (req.url.startsWith('/slow')) return setTimeout(() => res.end('<title>done</title>away'), 2000);
  if (req.url.startsWith('/more')) {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    return res.end(fs.readFileSync(path.join(__dirname, 'more.html')));
  }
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
  // The banner's shadow root is closed so pages can't read it; Playwright
  // can't reach into a closed one, so the test copy opens it.
  const content = path.join(dir, 'content.js');
  fs.writeFileSync(content, fs.readFileSync(content, 'utf8').replace("mode: 'closed'", "mode: 'open'"));
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json')));
  manifest.host_permissions = [ORIGIN, OTHER, THIRD].map((o) => o + '/*');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return dir;
}

(async () => {
  await new Promise((r) => server.listen(PORT, r));
  const third = http.createServer((req, res) => server.emit('request', req, res));
  await new Promise((r) => third.listen(PORT + 1, r));
  const ext = extensionCopy();
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'formstash-profile-')), {
    executablePath: process.env.CHROME || undefined,
    // Playwright's headless shell can't run extensions; the full build can.
    channel: process.env.CHROME ? undefined : 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  try {
    if (!ctx.serviceWorkers().length) await ctx.waitForEvent('serviceworker');
    // Only the main test site is enabled; the others are for suggest mode.
    const sw0 = ctx.serviceWorkers()[0];
    for (let i = 0; i < 50 && !(await sw0.evaluate(async () => 'fs:sites' in (await chrome.storage.local.get('fs:sites')))); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await sw0.evaluate((o) => chrome.storage.local.set({ 'fs:sites': [o] }), ORIGIN);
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
    const docValue = (await sessions()).map((x) => x.values['id:doc']).find(Boolean);
    assert.ok(docValue.files[0].ref && !docValue.files[0].data, 'file bytes are stored apart from the session');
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
    await popup.getByText('recording now').waitFor();
    assert.equal(
      await popup.locator('li', { hasText: 'recording now' }).getByRole('button', { name: 'Restore' }).count(),
      0,
      'no Restore on the session the page is recording',
    );
    assert.ok(
      await popup.locator('li', { hasText: 'recording now' }).getByRole('button', { name: 'Delete' }).isDisabled(),
      'the session the page is recording cannot be deleted',
    );
    const lockedItem = popup.locator('li.locked');
    await lockedItem.waitFor();
    assert.ok(await lockedItem.getByRole('button', { name: 'Delete' }).isDisabled());
    await lockedItem.getByTitle('Bookmark: keep it and give it a name').click();
    await popup.getByPlaceholder('Name this bookmark').fill('TPA trip');
    await popup.waitForTimeout(500);
    await popup.reload();
    await popup.getByRole('heading', { name: 'Bookmarked' }).waitFor();
    assert.equal(await popup.locator('li.locked input.name').inputValue(), 'TPA trip');
    const loose = popup.locator('li:not(.locked)').filter({ hasNotText: 'recording now' }).first();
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
    // One more session, from a tab closed since, to lock.
    const extra = await ctx.newPage();
    await extra.goto(ORIGIN + '/');
    await extra.waitForTimeout(800);
    await extra.fill('#name', 'From a closed tab');
    await extra.waitForTimeout(1500);
    await extra.close();
    const all = await sessions();
    const current = (await sw.evaluate((id) => chrome.tabs.sendMessage(id, { fs: 'current' }, { frameId: 0 }), tabId)).id;
    const keepLocked = all.find((s) => s.id !== live.id && s.id !== current && s.copyOf !== live.id);
    await sw.evaluate((id) => chrome.storage.local.set({ ['fs:m:' + id]: { locked: true } }), keepLocked.id);
    await popup.reload();
    await popup.getByRole('button', { name: 'Delete all' }).click();
    await popup.getByText(/Delete \d+ sessions?\? Bookmarked and locked ones stay, and so does the one being recorded\./).waitFor();
    await popup.screenshot({ path: path.join(os.tmpdir(), 'formstash-delete-all.png') });
    await popup.getByRole('button', { name: 'Cancel' }).click();
    assert.equal((await sessions()).length, all.length, 'cancel keeps them');
    await popup.getByRole('button', { name: 'Delete all' }).click();
    await popup.locator('h2.bar').getByRole('button', { name: 'Delete', exact: true }).click();
    await popup.waitForTimeout(300);
    const left = (await sessions()).map((s) => s.id).sort();
    assert.deepEqual(left, [live.id, keepLocked.id, current].sort(), 'only the bookmark, the locked one and the one being recorded stay');
    // The copy made after locking shared the locked session's file.
    const lockedFile = 'fs:f:' + live.values['id:doc'].files[0].ref;
    assert.ok(await sw.evaluate(async (k) => k in (await chrome.storage.local.get(k)), lockedFile), 'a locked session keeps its file when its copy is deleted');
    console.log('ok: delete all keeps bookmarked and locked sessions');

    // Pause: nothing is saved, restoring still works, Resume saves the page.
    await popup.reload();
    await popup.getByRole('button', { name: 'Pause' }).click();
    await popup.getByText('Paused on this site').waitFor();
    // Paused, nothing is being recorded: every unlocked session can go.
    assert.equal(await popup.getByText('recording now').count(), 0);
    for (const b of await popup.locator('li:not(.locked)').getByRole('button', { name: 'Delete' }).all()) assert.ok(await b.isEnabled());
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

    // More cases, on a second page: secrets, sends detection, guards.
    const more = await ctx.newPage();
    await more.goto(ORIGIN + '/more');
    await more.waitForTimeout(800);
    const moreSession = async () => (await sessions()).filter((x) => x.path.startsWith('/more')).sort((a, b) => b.updated - a.updated)[0];
    const clicks = async () => (await moreSession()).events.filter((e) => e.t === 'click').map((e) => [e.d.text, e.sends]);
    const SECRET = 'hunter2secret';
    // An ordinary field that holds the password typed so far, for a moment.
    await more.fill('#who', 'hunter2@example.com');
    await more.waitForTimeout(600);
    await more.fill('#pw', SECRET.slice(0, 7));
    await more.waitForTimeout(1300);
    await more.fill('#pw', SECRET);
    await more.click('#inc'); // something more to save
    await more.waitForTimeout(1500);
    assert.equal((await moreSession()).values['id:who']?.v, 'hunter2@example.com', 'a field that held the start of the password for a moment is still saved');
    await more.fill('#who', 'Grace Hopper');
    await more.click('#eye'); // a "show password" toggle makes it a text field
    await more.click('#check'); // a request with the password in its address
    await more.waitForTimeout(2500);
    const everything = await sw.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)));
    assert.ok(!everything.includes(SECRET), 'the password is stored nowhere, shown or sent in an address');
    assert.deepEqual((await clicks()).slice(-2), [['Show', false], ['Check', 'GET to localhost:8765']]);
    // Toggles that replace the password field with a new text field.
    const PIN = 'pin-31415926';
    const CODE = 'code-27182818';
    await more.fill('#pin', PIN);
    await more.fill('#code', CODE);
    await more.waitForTimeout(500);
    await more.click('#swap');
    await more.click('#swap2');
    await more.waitForTimeout(500);
    await more.fill('#pinShown', 'typed-after-the-swap'); // the name ties it to the password
    await more.fill('#codeShown', CODE.slice(0, -1)); // the shown password, corrected
    await more.evaluate(() => (document.querySelector('#clearBox').hidden = false));
    await more.fill('#masked', 'masked-16180339'); // a text field the page masks itself
    // A card number in a field named like anything else, typed key by key:
    // the digits on the way are saved, then taken back.
    await more.locator('#ref1').pressSequentially('4111 1111 1111', { delay: 30 });
    await more.waitForTimeout(1500);
    assert.ok((await sw.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)))).includes('4111 1111 1111'), 'partial digits saved');
    await more.locator('#ref1').pressSequentially(' 1111', { delay: 30 });
    await more.fill('#ref2', '1234 5678 9012 3456'); // long, but not a card number
    await more.waitForTimeout(2000);
    const storage = () => sw.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)));
    const stored = await storage();
    for (const s of [PIN, CODE, CODE.slice(0, -1), 'typed-after-the-swap', 'masked-16180339', '4111 1111 1111']) assert.ok(!stored.includes(s), `${s} is not stored`);
    assert.ok(stored.includes('1234 5678 9012 3456'), 'another long number is stored');
    // Typed in the clear and saved, then made a password field (the same
    // field, or a new one in its place): what was saved is taken back.
    const KEY = 'key-14142135';
    const TOKEN = 'token-17320508';
    await more.fill('#key1', KEY);
    await more.click('#inc'); // so the timeline holds two values of it
    await more.fill('#key1', KEY + '-more');
    await more.fill('#tokenShown', TOKEN);
    await more.waitForTimeout(1500);
    const clear = await storage();
    assert.ok(clear.includes(KEY) && clear.includes(TOKEN), 'saved while in the clear');
    await more.click('#hide');
    await more.click('#swap3');
    await more.waitForTimeout(2500);
    for (const s of [KEY, TOKEN]) assert.ok(!(await storage()).includes(s), `${s} is taken back`);
    assert.equal((await moreSession()).values['id:who'].v, 'Grace Hopper', 'the other fields stay');
    // The same when it was all the page had typed: the saved session goes.
    const solo = await ctx.newPage();
    await solo.goto(ORIGIN + '/more?solo');
    await solo.waitForTimeout(800);
    await solo.evaluate(() => (document.querySelector('#clearBox').hidden = false));
    await solo.fill('#key1', KEY);
    await solo.waitForTimeout(1500);
    assert.ok((await sessions()).some((x) => x.url.includes('solo')), 'saved while in the clear');
    await solo.click('#hide');
    await solo.waitForTimeout(2500);
    assert.ok(!(await sessions()).some((x) => x.url.includes('solo')), 'a session left with nothing but a password is deleted');
    await solo.close();
    console.log('ok: a shown password and an address carrying it are not stored');

    await more.click('#chain'); // sends after an unrelated first request
    await more.waitForTimeout(2500);
    await more.dblclick('#later'); // both clicks of a double click sent
    await more.waitForTimeout(2500);
    await more.click('#beacon');
    await more.waitForTimeout(2000);
    assert.deepEqual((await clicks()).slice(-4), [
      ['Next', 'POST to localhost:8765'],
      ['Go on', 'POST to localhost:8765'],
      ['Go on', 'POST to localhost:8765'],
      ['Ping', 'POST to localhost:8765'],
    ]);
    await more.click('#away'); // navigates, the next page takes 2 s to come
    await more.waitForURL(/slow/, { timeout: 10000 });
    await more.goto(ORIGIN + '/more');
    const away = (await sessions()).flatMap((x) => x.events).filter((e) => e.d?.text === 'Onward');
    assert.ok(away.length && away.every((e) => e.sends), 'a click that left the page is marked: ' + JSON.stringify(away));
    console.log('ok: chained, double-clicked, beacon and navigating sends are all marked');

    // A file too large to keep is recorded as such; a single-page route
    // change before typing gives the session its path; radio groups of the
    // same name in two forms are kept apart.
    await more.waitForTimeout(800);
    await more.click('#route');
    await more.setInputFiles('#big', { name: 'big.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(11 * 1024 * 1024) });
    await more.check('#f2 input[value=m]');
    await more.waitForTimeout(1500);
    const routed = await moreSession();
    assert.equal(routed.path, '/more/step2');
    assert.deepEqual(routed.values['id:big'], { files: [], tooLarge: ['big.bin'] });
    assert.deepEqual(routed.values['radio:size:1'], { v: 'm' });
    assert.equal(routed.values['radio:size:0'], undefined);
    console.log('ok: too-large file, single-page path and radio groups per form');

    // The banner: page scripts can't press it; a double click restores once.
    await more.click('#inc');
    await more.fill('#who', 'Counted once');
    await more.waitForTimeout(2000);
    await more.goto(ORIGIN + '/more/step2');
    const banner = more.getByRole('button', { name: 'Restore' });
    await banner.waitFor({ timeout: 5000 });
    await more.evaluate(() => document.querySelector('formstash-ui').shadowRoot.querySelector('button').click());
    await more.waitForTimeout(1000);
    assert.equal(await more.inputValue('#who'), '', 'a script click on the banner does nothing');
    // Faded by the page, the banner's buttons do not work until it is shown again.
    const bannerHost = more.locator('formstash-ui');
    await bannerHost.evaluate((h) => (h.style.opacity = '0.05'));
    await more.waitForTimeout(800);
    assert.ok(await banner.isDisabled(), 'a faded banner cannot be clicked');
    await bannerHost.evaluate((h) => (h.style.opacity = ''));
    await more.waitForTimeout(800);
    assert.ok(await banner.isEnabled(), 'shown again, it can');
    await banner.dblclick();
    await more.getByText(/Restore finished/).waitFor({ timeout: 20000 });
    assert.equal(await more.textContent('#n'), '1', 'restored once, not twice');
    assert.equal(await more.inputValue('#who'), 'Counted once');
    assert.ok(await more.isChecked('#f2 input[value=m]'));
    assert.ok(!(await more.isChecked('#f1 input[value=m]')));
    console.log('ok: banner ignores script clicks, a double click restores once');

    // A session from another page asks before restoring here.
    const fromRoot = (await sessions()).find((x) => x.path === '/' && Object.keys(x.values).length);
    const moreTab = await sw.evaluate(async (o) => (await chrome.tabs.query({ url: o + '/more/*' }))[0].id, ORIGIN);
    await sw.evaluate(([t, id]) => chrome.tabs.sendMessage(t, { fs: 'restore', id }), [moreTab, fromRoot.id]);
    await more.getByText(/saved on \/, and this page is \/more\/step2/).waitFor({ timeout: 5000 });
    await more.getByRole('button', { name: 'Cancel' }).click();
    console.log('ok: a session from another page asks first');

    // Suggest mode: on a site not enabled, formstash only watches, in memory,
    // and offers to record when the user starts filling a long form.
    await sw.evaluate(() => chrome.storage.local.set({ 'fs:suggest': true }));
    await new Promise((r) => setTimeout(r, 800));
    const fromSite = async (o) => (await sessions()).filter((x) => x.origin === o);
    const sug = await ctx.newPage();
    await sug.goto(OTHER + '/more'); // a short form: no suggestion
    await sug.waitForTimeout(800);
    await sug.fill('#who', 'Short form');
    await sug.waitForTimeout(1500);
    assert.equal(await sug.getByRole('button', { name: 'Record this site' }).count(), 0, 'no suggestion on a short form');
    await sug.goto(OTHER + '/');
    await sug.waitForTimeout(800);
    await sug.click('#inc'); // a click before choosing to record
    await sug.fill('#name', 'Typed before recording');
    const fileKeys = () => sw.evaluate(async () => Object.keys(await chrome.storage.local.get(null)).filter((k) => k.startsWith('fs:f:')));
    const filesBefore = await fileKeys();
    await sug.setInputFiles('#doc', { name: 'watched.txt', mimeType: 'text/plain', buffer: Buffer.from('WATCHED') });
    const suggestion = sug.getByRole('button', { name: 'Record this site' });
    await suggestion.waitFor({ timeout: 5000 });
    await sug.waitForTimeout(1500);
    assert.equal((await fromSite(OTHER)).length, 0, 'watching saves nothing');
    assert.deepEqual(await fileKeys(), filesBefore, "watching saves no file's bytes either");
    await suggestion.click();
    await sug.waitForTimeout(1000);
    const [caught] = await fromSite(OTHER);
    assert.equal(caught.values['id:name'].v, 'Typed before recording');
    assert.ok((await fileKeys()).includes('fs:f:' + caught.values['id:doc'].files[0].ref), 'the file picked before recording is saved with it');
    assert.ok(caught.events.some((e) => e.t === 'click' && e.d.text === '+'), 'the click before recording is kept');
    assert.ok((await sw.evaluate(() => chrome.storage.local.get('fs:sites')))['fs:sites'].includes(OTHER));
    const sugTab = await sw.evaluate(async (o) => (await chrome.tabs.query({ url: o + '/*' }))[0].id, OTHER);
    assert.equal(await sw.evaluate((id) => tabState.get(id), sugTab), 'on');
    console.log('ok: suggest mode watches in memory and records from page load once chosen');

    // "Never on this site" stops asking there, and the sessions page lists it.
    await sug.goto(THIRD + '/');
    await sug.waitForTimeout(800);
    await sug.fill('#name', 'Not here');
    await sug.getByRole('button', { name: 'Never on this site' }).click({ timeout: 5000 });
    await sug.waitForTimeout(500); // the background takes the site out of its scripts
    await sug.reload();
    await sug.waitForTimeout(800);
    await sug.fill('#name', 'Still not here');
    await sug.waitForTimeout(1500);
    assert.equal(await sug.getByRole('button', { name: 'Record this site' }).count(), 0, 'not asked again');
    assert.equal((await fromSite(THIRD)).length, 0);
    // A change to the lists brings formstash to open tabs, but not to this one.
    const setNever = (list) => sw.evaluate((l) => chrome.storage.local.set({ 'fs:never': l }), list);
    await setNever([THIRD, 'http://elsewhere.invalid']);
    await sug.waitForTimeout(3000);
    assert.equal(await sug.evaluate(() => document.documentElement.dataset.fsHook), undefined, 'nothing is added to a tab of a site turned down');
    await setNever([THIRD]);
    await manage.reload();
    assert.ok(await manage.locator('#suggest').isChecked());
    await manage.getByText('Never suggested on:').waitFor();
    assert.ok(await manage.locator('.chip', { hasText: `localhost:${PORT + 1}` }).isVisible());
    // Enabling the site records there and keeps the never choice; disabled
    // again, it is still not asked.
    await sw.evaluate(async (o) => {
      const list = (await chrome.storage.local.get('fs:sites'))['fs:sites'];
      if (!list.includes(o)) list.push(o);
      await chrome.storage.local.set({ 'fs:sites': list });
    }, THIRD);
    await new Promise((r) => setTimeout(r, 800));
    await sug.reload();
    await sug.waitForTimeout(800);
    await sug.fill('#name', 'Recorded while enabled');
    await sug.waitForTimeout(1500);
    const newest = (await fromSite(THIRD)).sort((a, b) => b.updated - a.updated)[0];
    assert.equal(newest?.values['id:name'].v, 'Recorded while enabled');
    assert.ok((await sw.evaluate(() => chrome.storage.local.get('fs:never')))['fs:never'].includes(THIRD), 'never kept');
    await sw.evaluate(async (o) => {
      const list = (await chrome.storage.local.get('fs:sites'))['fs:sites'].filter((x) => x !== o);
      await chrome.storage.local.set({ 'fs:sites': list });
    }, THIRD);
    await new Promise((r) => setTimeout(r, 800));
    await sug.reload();
    await sug.waitForTimeout(800);
    await sug.fill('#name', 'Disabled again');
    await sug.waitForTimeout(1500);
    assert.equal(await sug.getByRole('button', { name: 'Record this site' }).count(), 0, 'still not asked');
    console.log('ok: never on this site is kept, listed, and survives enabling');

    // A pause outlives disabling: chosen to record from the suggestion, the
    // site stays paused, and the banner says so.
    await setNever([]);
    await sw.evaluate((o) => chrome.storage.local.set({ ['fs:p:' + o]: true }), THIRD);
    await new Promise((r) => setTimeout(r, 800));
    const countThird = (await fromSite(THIRD)).length;
    await sug.reload();
    await sug.waitForTimeout(800);
    await sug.fill('#name', 'Typed while paused');
    await sug.getByRole('button', { name: 'Record this site' }).click({ timeout: 5000 });
    await sug.getByText(/This site is paused/).waitFor({ timeout: 5000 });
    await sug.waitForTimeout(1000);
    assert.equal((await fromSite(THIRD)).length, countThird, 'nothing saved while paused');
    await sw.evaluate(async (o) => {
      const list = (await chrome.storage.local.get('fs:sites'))['fs:sites'].filter((x) => x !== o);
      await chrome.storage.local.set({ 'fs:sites': list, 'fs:never': [o] });
    }, THIRD);
    await new Promise((r) => setTimeout(r, 800));
    await sw.evaluate((o) => chrome.storage.local.remove('fs:p:' + o), THIRD);
    console.log('ok: a paused site says so when recording is chosen');

    // Added by hand to a page still loading, the hook knows it came late
    // (Chrome holds the injection until the page has loaded).
    const loading = await ctx.newPage();
    const loaded = loading.goto(THIRD + '/loading');
    await loading.waitForTimeout(500);
    const loadingTab = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0]?.id, THIRD + '/loading');
    assert.equal(await sw.evaluate((id) => inject(id).then(() => 'ok'), loadingTab), 'ok');
    await loaded;
    assert.equal(await loading.evaluate(() => document.documentElement.dataset.fsHook), 'late');
    await loading.close();
    console.log('ok: a hook added to a page still loading reports joining late');

    // A file no session holds is deleted when the extension starts.
    await sw.evaluate(() => chrome.storage.local.set({ 'fs:f:orphan-test': 'data:,' }));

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
    const filesLeft = await sw2.evaluate(async () => Object.keys(await chrome.storage.local.get(null)).filter((k) => k.startsWith('fs:f:')));
    assert.ok(!filesLeft.includes('fs:f:orphan-test'), 'the loose file is deleted');
    const kept = await sw2.evaluate(async () => (await chrome.storage.local.get(null)));
    const heldKeys = Object.values(kept).filter((s) => s?.events).flatMap((s) => Object.values(s.values).flatMap((v) => (v?.files || []).map((f) => 'fs:f:' + f.ref)));
    assert.ok(heldKeys.length && heldKeys.every((k) => filesLeft.includes(k)), 'files sessions hold are kept');
    console.log('ok: turned off and on, formstash returns to open tabs and tidies files');
  } finally {
    await ctx.close();
    server.close();
    third.close();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
