// Session storage shared by the content script and the popup.
// `var` so that injecting the script twice into one page does not throw.
//
// A session is stored under `fs:s:<id>` and written only by the page that
// records it. What the user sets on it (bookmark, name, lock) is stored apart,
// under `fs:m:<id>`, so the recorder's saves never overwrite it.
var FS = {
  PREFIX: 'fs:s:',
  META: 'fs:m:',
  FILE: 'fs:f:', // a saved file's bytes, apart so lists stay small
  KEEP: 20, // unprotected sessions kept per site

  // Writes at once, without awaiting anything first: called while a page is
  // closing, a write that waits for anything never happens.
  // `files`: file bytes not stored yet (storage key -> data), written with it.
  save(session, files = {}) {
    return chrome.storage.local.set({ ...files, [FS.PREFIX + session.id]: session });
  },

  async get(id) {
    const key = FS.PREFIX + id;
    return (await chrome.storage.local.get(key))[key];
  },

  // Every stored key, without loading what is stored under them.
  async keys() {
    if (chrome.storage.local.getKeys) return chrome.storage.local.getKeys();
    return Object.keys(await chrome.storage.local.get(null));
  },

  // Sessions newest first, each with its `meta`: { starred, name, locked }.
  async list(origin) {
    const keys = (await FS.keys()).filter((k) => k.startsWith(FS.PREFIX) || k.startsWith(FS.META));
    const all = keys.length ? await chrome.storage.local.get(keys) : {};
    return Object.entries(all)
      .filter(([k, s]) => k.startsWith(FS.PREFIX) && (!origin || s.origin === origin))
      .map(([, s]) => ({ ...s, meta: all[FS.META + s.id] || {} }))
      .sort((a, b) => b.updated - a.updated);
  },

  async getMeta(id) {
    const key = FS.META + id;
    return (await chrome.storage.local.get(key))[key] || {};
  },

  // Read-modify-write changes one at a time, so a name typed while the star
  // is clicked does not undo the star.
  _queue: Promise.resolve(),
  queued(fn) {
    const run = FS._queue.then(fn);
    FS._queue = run.catch(() => {});
    return run;
  },

  setMeta(id, patch) {
    return FS.queued(async () => {
      const meta = { ...(await FS.getMeta(id)), ...patch };
      await chrome.storage.local.set({ [FS.META + id]: meta });
      return meta;
    });
  },

  // ------------------------------------------------------------ sites

  // The sites the user enabled, as origins. Recording needs both: the site
  // in this list and Chrome's access to it. With "suggest" on, formstash has
  // access to every site but records only on these.
  SITES: 'fs:sites',
  NEVER: 'fs:never', // sites where suggesting was turned down for good
  SUGGEST: 'fs:suggest',
  REGRANT: 'fs:regranting', // storage.session: access is being asked back

  async list_(key) {
    return (await chrome.storage.local.get(key))[key] || [];
  },
  sites: () => FS.list_(FS.SITES),
  never: () => FS.list_(FS.NEVER),

  _toggle(key, origin, on) {
    return FS.queued(async () => {
      const list = (await FS.list_(key)).filter((o) => o !== origin);
      if (on) list.push(origin);
      await chrome.storage.local.set({ [key]: list });
    });
  },
  // Independent of the never list: that one is only about being asked on a
  // site that is not enabled, and stays as it is when the site is enabled
  // or disabled.
  setSite: (origin, on) => FS._toggle(FS.SITES, origin, on),
  setNever: (origin, on) => FS._toggle(FS.NEVER, origin, on),

  async suggestOn() {
    return Boolean((await chrome.storage.local.get(FS.SUGGEST))[FS.SUGGEST]);
  },
  setSuggest: (on) => chrome.storage.local.set({ [FS.SUGGEST]: Boolean(on) }),

  // Recording here: enabled by the user, and Chrome lets formstash in.
  // Extension pages only (content scripts have no permissions API).
  async enabled(origin) {
    return (await FS.sites()).includes(origin) && chrome.permissions.contains({ origins: [origin + '/*'] });
  },

  // A granted pattern naming one site (`https://example.com/*`) as an origin.
  originOf(pattern) {
    const m = /^(https?:\/\/[^*/]+)\/\*$/.exec(pattern);
    return m ? m[1] : null;
  },

  // ------------------------------------------------------------ files

  async putFile(data) {
    const ref = crypto.randomUUID();
    await chrome.storage.local.set({ [FS.FILE + ref]: data });
    return ref;
  },

  // A saved file's data URL: stored apart, or inline in older sessions.
  async fileData(f) {
    if (!f.ref) return f.data;
    const key = FS.FILE + f.ref;
    return (await chrome.storage.local.get(key))[key];
  },

  // The keys of the files a session holds, to delete them with it.
  fileKeys(s) {
    const out = new Set();
    const add = (v) => v?.files?.forEach((f) => f.ref && out.add(FS.FILE + f.ref));
    Object.values(s.values || {}).forEach(add);
    (s.events || []).forEach((e) => add(e.v));
    return [...out];
  },

  // Everything a session leaves in storage.
  keysOf: (s) => [FS.PREFIX + s.id, FS.META + s.id, ...FS.fileKeys(s)],

  // Older sessions kept file bytes inline: move them apart.
  async migrateFiles() {
    for (const s of await FS.list()) {
      const files = [...Object.values(s.values || {}), ...(s.events || []).map((e) => e.v)]
        .flatMap((v) => v?.files || [])
        .filter((f) => f.data && !f.ref);
      if (!files.length) continue;
      for (const f of files) {
        f.ref = await FS.putFile(f.data);
        delete f.data;
      }
      delete s.meta;
      await FS.save(s);
    }
  },

  // ------------------------------------------------------------ deleting

  // Delete file bytes no session holds (a file replaced by a later pick, or
  // left by an older version). Keys are read before sessions: a file is
  // written together with its session, so a file seen first has its
  // session by the time sessions are read.
  async sweepFiles() {
    const files = (await FS.keys()).filter((k) => k.startsWith(FS.FILE));
    if (!files.length) return;
    const held = new Set((await FS.list()).flatMap(FS.fileKeys));
    const loose = files.filter((k) => !held.has(k));
    if (loose.length) await chrome.storage.local.remove(loose);
  },

  // Delete sessions, but not the files that a session left behind still
  // holds: a locked session and the copy made from it share theirs.
  async drop(gone) {
    if (!gone.length) return;
    const ids = new Set(gone.map((s) => s.id));
    const held = new Set((await FS.list()).filter((s) => !ids.has(s.id)).flatMap(FS.fileKeys));
    await chrome.storage.local.remove(gone.flatMap(FS.keysOf).filter((k) => !held.has(k)));
  },

  async remove(id) {
    if ((await FS.getMeta(id)).locked) throw new Error('This session is locked. Unlock it to delete it.');
    const s = await FS.get(id);
    if (s) await FS.drop([s]);
    else await chrome.storage.local.remove([FS.PREFIX + id, FS.META + id]);
  },

  // Delete every session of a site except bookmarked and locked ones.
  // `keep`: ids of sessions being recorded, which stay too.
  async removeLoose(origin, keep = []) {
    const loose = (await FS.list(origin)).filter((s) => !s.meta.starred && !s.meta.locked && !keep.includes(s.id));
    await FS.drop(loose);
    return loose.length;
  },

  // Bookmarked and locked sessions are never pruned.
  async prune(origin) {
    const loose = (await FS.list(origin)).filter((s) => !s.meta.starred && !s.meta.locked);
    await FS.drop(loose.slice(FS.KEEP));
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
