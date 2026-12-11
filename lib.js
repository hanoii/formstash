// Session storage shared by the content script and the popup.
// `var` so that injecting the script twice into one page does not throw.
var FS = {
  PREFIX: 'fs:s:',
  KEEP: 20,

  async save(session) {
    await chrome.storage.local.set({ [FS.PREFIX + session.id]: session });
  },

  async get(id) {
    const key = FS.PREFIX + id;
    return (await chrome.storage.local.get(key))[key];
  },

  async list(origin) {
    const all = await chrome.storage.local.get(null);
    return Object.entries(all)
      .filter(([k, s]) => k.startsWith(FS.PREFIX) && (!origin || s.origin === origin))
      .map(([, s]) => s)
      .sort((a, b) => b.updated - a.updated);
  },

  async remove(id) {
    await chrome.storage.local.remove(FS.PREFIX + id);
  },

  async prune(origin) {
    const old = (await FS.list(origin)).slice(FS.KEEP).map((s) => FS.PREFIX + s.id);
    if (old.length) await chrome.storage.local.remove(old);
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
