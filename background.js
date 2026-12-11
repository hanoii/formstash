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

// The icon shows "on" in tabs where formstash is recording. The content
// script announces itself; a new page load clears the badge until it does.
function badge(tabId, on) {
  chrome.action.setBadgeText({ tabId, text: on ? 'on' : '' }).catch(() => {});
  chrome.action
    .setTitle({ tabId, title: on ? 'formstash: recording on this site' : 'formstash' })
    .catch(() => {});
}
chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });
chrome.action.setBadgeTextColor?.({ color: '#ffffff' });
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading') badge(tabId, false);
  // Single-page apps report loading without a new page: ask whether the
  // recorder is still there.
  if (info.status === 'complete') {
    chrome.tabs
      .sendMessage(tabId, { fs: 'ping' }, { frameId: 0 })
      .then((res) => res?.ok && badge(tabId, true))
      .catch(() => {});
  }
});

chrome.runtime.onInstalled.addListener(sync);
chrome.runtime.onStartup.addListener(sync);
chrome.permissions.onRemoved.addListener(async ({ origins = [] }) => {
  await sync();
  // Stop recording in open tabs of the disabled sites, without reloading them.
  if (!origins.length) return;
  for (const tab of await chrome.tabs.query({})) {
    chrome.tabs
      .sendMessage(tab.id, { fs: 'disabled', origins })
      .then((res) => res?.stopped && badge(tab.id, false))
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
  if (msg?.fs === 'active' && sender.tab && sender.frameId === 0) badge(sender.tab.id, true);
  if (msg?.fs === 'inject') {
    inject(msg.tabId).then(
      () => reply({ ok: true }),
      (err) => reply({ ok: false, error: String(err) }),
    );
    return true;
  }
});
