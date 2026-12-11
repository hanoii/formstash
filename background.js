// The granted optional host permissions are the list of enabled sites.
// Content scripts are registered for exactly those origins.

const SCRIPTS = (matches) => [
  { id: 'fs-hook', matches, js: ['hook.js'], runAt: 'document_start', world: 'MAIN' },
  { id: 'fs-content', matches, js: ['lib.js', 'content.js'], runAt: 'document_idle' },
];

async function sync() {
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

chrome.runtime.onInstalled.addListener(sync);
chrome.runtime.onStartup.addListener(sync);
chrome.permissions.onRemoved.addListener(sync);
chrome.permissions.onAdded.addListener(async ({ origins = [] }) => {
  await sync();
  // Start recording in tabs that were already open, without reloading them.
  if (!origins.length) return;
  for (const tab of await chrome.tabs.query({ url: origins })) {
    inject(tab.id).catch((err) => console.warn('formstash: inject failed', err));
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.fs === 'inject') {
    inject(msg.tabId).then(
      () => reply({ ok: true }),
      (err) => reply({ ok: false, error: String(err) }),
    );
    return true;
  }
});
