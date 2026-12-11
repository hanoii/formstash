// Session storage shared by the content script and the popup.
// `var` so that injecting the script twice into one page does not throw.
//
// A session is stored under `fs:s:<id>` and written only by the page that
// records it. What the user sets on it (bookmark, name, lock) is stored apart,
// under `fs:m:<id>`, so the recorder's saves never overwrite it.
var FS = {
  PREFIX: 'fs:s:',
  META: 'fs:m:',
  KEEP: 20, // unprotected sessions kept per site

  async save(session) {
    await chrome.storage.local.set({ [FS.PREFIX + session.id]: session });
  },

  async get(id) {
    const key = FS.PREFIX + id;
    return (await chrome.storage.local.get(key))[key];
  },

  // Sessions newest first, each with its `meta`: { starred, name, locked }.
  async list(origin) {
    const all = await chrome.storage.local.get(null);
    return Object.entries(all)
      .filter(([k, s]) => k.startsWith(FS.PREFIX) && (!origin || s.origin === origin))
      .map(([, s]) => ({ ...s, meta: all[FS.META + s.id] || {} }))
      .sort((a, b) => b.updated - a.updated);
  },

  async getMeta(id) {
    const key = FS.META + id;
    return (await chrome.storage.local.get(key))[key] || {};
  },

  async setMeta(id, patch) {
    const meta = { ...(await FS.getMeta(id)), ...patch };
    await chrome.storage.local.set({ [FS.META + id]: meta });
    return meta;
  },

  async remove(id) {
    if ((await FS.getMeta(id)).locked) throw new Error('This session is locked. Unlock it to delete it.');
    await chrome.storage.local.remove([FS.PREFIX + id, FS.META + id]);
  },

  // Delete every session of a site except bookmarked and locked ones.
  async removeLoose(origin) {
    const loose = (await FS.list(origin)).filter((s) => !s.meta.starred && !s.meta.locked);
    await chrome.storage.local.remove(loose.flatMap((s) => [FS.PREFIX + s.id, FS.META + s.id]));
    return loose.length;
  },

  // Bookmarked and locked sessions are never pruned.
  async prune(origin) {
    const loose = (await FS.list(origin)).filter((s) => !s.meta.starred && !s.meta.locked);
    const old = loose.slice(FS.KEEP).flatMap((s) => [FS.PREFIX + s.id, FS.META + s.id]);
    if (old.length) await chrome.storage.local.remove(old);
  },

  // A paused site saves nothing; restoring still works. Stored per origin.
  async isPaused(origin) {
    const key = 'fs:p:' + origin;
    return Boolean((await chrome.storage.local.get(key))[key]);
  },

  async setPaused(origin, paused) {
    if (paused) await chrome.storage.local.set({ ['fs:p:' + origin]: true });
    else await chrome.storage.local.remove('fs:p:' + origin);
  },

  // Ask a tab's formstash something; undefined if it is not there or does not
  // answer in `ms`. A page held by a dialog (alert, confirm) never answers.
  askTab(tabId, msg, ms = 500) {
    const late = new Promise((r) => setTimeout(r, ms));
    return Promise.race([chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }), late]).catch(() => undefined);
  },

  fieldCount: (s) => Object.keys(s.values || {}).length,

  time(ms) {
    const d = new Date(ms);
    const today = new Date().toDateString() === d.toDateString();
    return today
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
  },
};
