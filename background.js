// Which sites formstash records on is the user's list (FS.sites); Chrome's
// host permissions say where it may run at all. Content scripts are
// registered for the enabled sites, or, with "suggest" on, for every site
// formstash may run on, where the content script only watches (in memory)
// until the user chooses to record. Sites turned down for good are left out.

const SCRIPTS = (matches, exclude) => {
  const common = { matches, ...(exclude.length ? { excludeMatches: exclude } : {}) };
  return [
    { id: 'fs-hook', ...common, js: ['hook.js'], runAt: 'document_start', world: 'MAIN' },
    { id: 'fs-content', ...common, js: ['lib.js', 'content.js'], runAt: 'document_idle' },
  ];
};

// The patterns formstash runs on now.
async function scope() {
  const { origins: granted = [] } = await chrome.permissions.getAll();
  if (await FS.suggestOn()) {
    const matches = granted.filter((o) => /^(https?|\*):\/\//.test(o) || o === '<all_urls>');
    // Turned-down sites are left out, unless enabled: those still record.
    const sites = await FS.sites();
    const exclude = (await FS.never()).filter((o) => !sites.includes(o)).map((o) => o + '/*');
    return { matches, exclude };
  }
  const matches = [];
  for (const o of await FS.sites()) {
    if (await chrome.permissions.contains({ origins: [o + '/*'] })) matches.push(o + '/*');
  }
  return { matches, exclude: [] };
}

// One at a time: two changes close together would otherwise register the
// same script ids twice.
let syncing = Promise.resolve();
const sync = () => (syncing = syncing.then(syncNow, syncNow));
async function syncNow() {
  const { matches, exclude } = await scope();
  const ids = (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id);
  if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
  if (matches.length) await chrome.scripting.registerContentScripts(SCRIPTS(matches, exclude));
}

// Before the list existed, the granted sites were the enabled ones.
async function initSites() {
  if (FS.SITES in (await chrome.storage.local.get(FS.SITES))) return;
  const { origins = [] } = await chrome.permissions.getAll();
  await chrome.storage.local.set({ [FS.SITES]: origins.map(FS.originOf).filter(Boolean) });
}

const ping = (tabId) => FS.askTab(tabId, { fs: 'ping' });

// Bring formstash to open tabs that do not have it: Chrome adds content
// scripts only to pages loaded afterwards. A copy left over from before a
// restart notices it is cut off within a second and steps aside.
async function reach({ matches, exclude }, wait = 0) {
  if (!matches.length) return;
  // Not to the sites turned down: nothing is added to their pages.
  const out = (t) => exclude.some((p) => t.url?.startsWith(p.slice(0, -1)));
  const tabs = (await chrome.tabs.query({ url: matches })).filter((t) => !t.discarded && !out(t));
  const missing = [];
  for (const t of tabs) if (!(await ping(t.id))?.ok) missing.push(t);
  if (!missing.length) return;
  if (wait) await new Promise((r) => setTimeout(r, wait));
  for (const t of missing) inject(t.id).catch(() => {});
}

// Tell the open tabs of some origins something.
async function tell(origins, msg) {
  if (!origins.length) return;
  for (const tab of await chrome.tabs.query({ url: origins.map((o) => o + '/*') })) {
    chrome.tabs
      .sendMessage(tab.id, msg, { frameId: 0 })
      .then((res) => res?.stopped && setState(tab.id, false))
      .catch(() => {});
  }
}

async function inject(tabId) {
  // Chrome waits for the page to finish loading before running these, so
  // the hook always sees a started page and reports joining late.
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
      .then((res) => res?.ok && res.mode === 'record' && setState(tabId, res.paused ? 'paused' : 'on'))
      .catch(() => {});
  }
});

// Once per start of the extension (install, update, reload, turned back on).
async function start() {
  if ((await chrome.storage.session.get('started')).started) return;
  await chrome.storage.session.set({ started: true });
  await initSites();
  await sync();
  FS.migrateFiles()
    .then(FS.sweepFiles)
    .catch((err) => console.warn('formstash: tidying files failed', err));
  await reach(await scope(), 1500);
}
start();

// The lists changed (popup, sessions page, the suggest banner).
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !(FS.SITES in changes || FS.NEVER in changes || FS.SUGGEST in changes)) return;
  await sync();
  const diff = (key) => {
    const before = changes[key]?.oldValue || [];
    const after = changes[key]?.newValue || [];
    return [after.filter((o) => !before.includes(o)), before.filter((o) => !after.includes(o))];
  };
  const [on, off] = diff(FS.SITES);
  tell(on, { fs: 'site-on' }); // a tab watching it starts recording
  tell(off, { fs: 'site-off' });
  tell(diff(FS.NEVER)[0], { fs: 'site-off' });
  if (FS.SUGGEST in changes && !changes[FS.SUGGEST].newValue) {
    for (const tab of await chrome.tabs.query({})) chrome.tabs.sendMessage(tab.id, { fs: 'suggest-off' }, { frameId: 0 }).catch(() => {});
  }
  await reach(await scope());
});

// Stop recording in open tabs no longer covered, without reloading them.
// Each tab checks itself against what is still granted: access may have
// come from a wider grant (a wildcard, all sites) than its own site.
async function stopUncovered() {
  const { origins: remaining = [] } = await chrome.permissions.getAll();
  for (const tab of await chrome.tabs.query({})) {
    chrome.tabs
      .sendMessage(tab.id, { fs: 'disabled', remaining })
      .then((res) => res?.stopped && setState(tab.id, false))
      .catch(() => {});
  }
}

chrome.permissions.onRemoved.addListener(async ({ origins = [] }) => {
  // Access to all sites taken away: no more suggesting.
  const { origins: remaining = [] } = await chrome.permissions.getAll();
  if (!remaining.some((o) => !FS.originOf(o)) && (await FS.suggestOn())) await FS.setSuggest(false);
  await sync();
  if (!origins.length) return;
  // Suggest mode turned off: the enabled sites' access is being asked back,
  // so their tabs are checked once Chrome has asked (below). A flag left by
  // a page closed mid-question is ignored after two minutes.
  const { [FS.REGRANT]: since } = await chrome.storage.session.get(FS.REGRANT);
  if (since && Date.now() - since < 120000) return;
  stopUncovered();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && FS.REGRANT in changes && !changes[FS.REGRANT].newValue) stopUncovered();
});
chrome.permissions.onAdded.addListener(async ({ origins = [] }) => {
  // A site granted one by one (the popup, or Chrome's site access menu) is
  // a site the user wants recorded.
  for (const o of origins.map(FS.originOf).filter(Boolean)) await FS.setSite(o, true);
  await sync();
  await reach(await scope());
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
