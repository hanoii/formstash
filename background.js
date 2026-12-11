// The granted optional host permissions are the list of enabled sites.
// Content scripts are registered for exactly those origins.

const SCRIPTS = (matches) => [
  { id: 'fs-hook', matches, js: ['hook.js'], runAt: 'document_start', world: 'MAIN' },
  { id: 'fs-content', matches, js: ['lib.js', 'content.js'], runAt: 'document_idle' },
];

// One at a time: two permission changes close together would otherwise
// register the same script ids twice.
let syncing = Promise.resolve();
const sync = () => (syncing = syncing.then(syncNow, syncNow));
async function syncNow() {
  const { origins = [] } = await chrome.permissions.getAll();
  const matches = origins.filter((o) => /^https?:/.test(o));
  const ids = (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id);
  if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
  if (matches.length) await chrome.scripting.registerContentScripts(SCRIPTS(matches));
}

async function inject(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['hook.js'], world: 'MAIN' });
  await chrome.scripting.executeScript({ target: { tabId }, files: ['lib.js', 'content.js'] });
}

importScripts('icons.js', 'lib.js');

// The toolbar icon shows the state of each tab: a red record dot where
// formstash is recording, an amber pause where the site is paused, a hollow
// gray circle elsewhere. The content script announces its state; a new page
// load resets the icon until it does.
const STATES = {
  on: 'formstash: recording on this site',
  paused: 'formstash: paused on this site, nothing is saved',
  off: 'formstash: not enabled here',
};
const imageCache = {};
const images = (state) =>
  (imageCache[state] ??= Object.fromEntries(
    [16, 32].map((n) => [n, drawIcon(state, n).getContext('2d').getImageData(0, 0, n, n)]),
  ));
const tabState = new Map(); // tab id -> state, read by the test

function setState(tabId, state) {
  const key = state === true ? 'on' : state || 'off';
  tabState.set(tabId, key);
  chrome.action.setIcon({ tabId, imageData: images(key) }).catch(() => {});
  chrome.action.setTitle({ tabId, title: STATES[key] }).catch(() => {});
}
chrome.action.setIcon({ imageData: images('off') }).catch(() => {}); // every tab's default
chrome.tabs.onRemoved.addListener((tabId) => tabState.delete(tabId));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading') setState(tabId, false);
  // Single-page apps report loading without a new page: ask whether the
  // recorder is still there.
  if (info.status === 'complete') {
    chrome.tabs
      .sendMessage(tabId, { fs: 'ping' }, { frameId: 0 })
      .then((res) => res?.ok && setState(tabId, res.paused ? 'paused' : 'on'))
      .catch(() => {});
  }
});

// Once per start of the extension (install, update, reload, turned back on):
// register the scripts, and bring formstash to tabs already open on enabled
// sites, which Chrome leaves without it until they reload. A copy left over
// from before notices it is cut off within a second and steps aside, so the
// new one waits that long.
async function start() {
  if ((await chrome.storage.session.get('started')).started) return;
  await chrome.storage.session.set({ started: true });
  await sync();
  FS.migrateFiles().catch((err) => console.warn('formstash: moving files failed', err));
  const { origins = [] } = await chrome.permissions.getAll();
  const matches = origins.filter((o) => /^https?:/.test(o));
  if (!matches.length) return;
  const tabs = (await chrome.tabs.query({ url: matches })).filter((t) => !t.discarded);
  const ping = (t) =>
    Promise.race([chrome.tabs.sendMessage(t.id, { fs: 'ping' }, { frameId: 0 }), new Promise((r) => setTimeout(r, 500))]).catch(() => null);
  const missing = [];
  for (const t of tabs) if (!(await ping(t))?.ok) missing.push(t);
  if (!missing.length) return;
  await new Promise((r) => setTimeout(r, 1500));
  for (const t of missing) inject(t.id).catch(() => {});
}
start();
chrome.permissions.onRemoved.addListener(async ({ origins = [] }) => {
  await sync();
  // Stop recording in open tabs no longer covered, without reloading them.
  // Each tab checks itself against what is still granted: access may have
  // come from a wider grant (a wildcard, all sites) than its own site.
  if (!origins.length) return;
  const { origins: remaining = [] } = await chrome.permissions.getAll();
  for (const tab of await chrome.tabs.query({})) {
    chrome.tabs
      .sendMessage(tab.id, { fs: 'disabled', remaining })
      .then((res) => res?.stopped && setState(tab.id, false))
      .catch(() => {});
  }
});
chrome.permissions.onAdded.addListener(async ({ origins = [] }) => {
  await sync();
  // Start recording in tabs that were already open, without reloading them.
  if (!origins.length) return;
  for (const tab of await chrome.tabs.query({ url: origins })) {
    inject(tab.id).catch((err) => console.warn('formstash: inject failed', err));
  }
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.fs === 'active' && sender.tab && sender.frameId === 0) setState(sender.tab.id, msg.paused ? 'paused' : 'on');
  if (msg?.fs === 'inject') {
    inject(msg.tabId).then(
      () => reply({ ok: true }),
      (err) => reply({ ok: false, error: String(err) }),
    );
    return true;
  }
});
