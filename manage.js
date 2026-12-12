// Every saved session, grouped by site: check what is saved, bookmark, lock,
// delete, or open the page and restore it there.
import { el, button, sessionItem, deleteAllHeading, enableSite } from './ui.js';

const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function note(text) {
  $('#note').hidden = !text;
  $('#note').textContent = text || '';
}
const ctx = { note, render: () => render() };

// Open the session's page in a new tab and restore it once formstash runs
// there. The site must be enabled.
async function openAndRestore(s) {
  note('');
  const tab = await chrome.tabs.create({ url: s.url });
  for (const until = Date.now() + 20000; Date.now() < until; ) {
    await sleep(300);
    if ((await chrome.tabs.get(tab.id)).status !== 'complete') continue;
    if ((await FS.askTab(tab.id, { fs: 'restore', id: s.id }))?.ok) return;
  }
  throw new Error('formstash did not start on the page in time.');
}

// Sessions being recorded right now, in open tabs. Discarded and frozen
// tabs can't answer, so they are not asked.
async function liveIds(origins) {
  if (!origins.length) return new Set();
  const tabs = await chrome.tabs.query({ url: origins.map((o) => o + '/*') });
  const live = tabs.filter((t) => !t.discarded && !t.frozen);
  const ids = await Promise.all(live.map((t) => FS.askTab(t.id, { fs: 'current' }).then((r) => r?.id)));
  return new Set(ids.filter(Boolean));
}

async function siteSection(origin, sessions, open) {
  const enabled = await FS.enabled(origin);
  const paused = enabled && (await FS.isPaused(origin));
  // Being recorded: not while paused, when nothing is saved.
  const live = paused ? new Set() : open;
  const state = !enabled ? ['off', 'Not enabled'] : paused ? ['paused', 'Paused'] : ['on', 'Recording'];

  const head = () => [
    el('span', { className: 'host', title: origin }, new URL(origin).host),
    el('span', { className: 'state ' + state[0] }, state[1]),
    el('span', { className: 'grow' }),
    !enabled &&
      button(
        'Enable',
        async () => {
          await enableSite(origin);
          render();
        },
        { className: 'small primary', title: 'Enable formstash on this site, to restore its sessions' },
      ),
  ];
  const h = deleteAllHeading(
    el('h2', { className: 'bar site' }),
    head,
    sessions,
    async () => {
      await FS.removeLoose(origin, [...live]);
      render();
    },
    live,
  );

  // Bookmarks first, then newest first.
  const sorted = [...sessions].sort((a, b) => Boolean(b.meta.starred) - Boolean(a.meta.starred));
  const items = sorted.map((s) =>
    sessionItem(
      s,
      {
        live: live.has(s.id) ? s.id : null,
        details: true,
        // Not the one a tab is recording: its values are already there.
        restore: enabled && !live.has(s.id) ? () => openAndRestore(s) : null,
        restoreLabel: 'Open and restore',
        restoreTitle: 'Open ' + s.url + ' in a new tab and restore this session there',
      },
      ctx,
    ),
  );
  return el('section', {}, h, el('ul', {}, ...items));
}

let rendering = Promise.resolve();
function render() {
  return (rendering = rendering.then(draw, draw));
}

// Suggest mode: on, it asks Chrome for access to all sites; off, it gives
// that access back. A site enabled while it was on never got access of its
// own (all sites covered it), so turning it off asks for the enabled sites'
// access in the same click. Chrome only grants what is not covered yet,
// hence all-sites access goes first.
const ALL_SITES = ['http://*/*', 'https://*/*'];
let enabledSites = []; // read ahead: a click allows a permission prompt only briefly
$('#suggest').onchange = async (e) => {
  if (e.target.checked) {
    await FS.setSuggest(true); // first, so the new access finds it on
    if (!(await chrome.permissions.request({ origins: ALL_SITES }))) await FS.setSuggest(false);
  } else {
    await FS.setSuggest(false);
    const want = enabledSites.map((o) => o + '/*');
    // While Chrome asks, open tabs of the enabled sites keep recording; the
    // background stops them afterwards if their access did not come back.
    if (want.length) await chrome.storage.session.set({ [FS.REGRANT]: Date.now() });
    let kept = false;
    try {
      await chrome.permissions.remove({ origins: ALL_SITES }).catch(() => {});
      kept = want.length && (await chrome.permissions.request({ origins: want }).catch(() => false));
    } finally {
      if (want.length) await chrome.storage.session.remove(FS.REGRANT);
    }
    // Sites disabled while suggest was on still hold their own access.
    const { origins = [] } = await chrome.permissions.getAll();
    const stale = origins.filter((p) => FS.originOf(p) && !want.includes(p));
    if (stale.length) await chrome.permissions.remove({ origins: stale }).catch(() => {});
    if (want.length && !kept) note('Your enabled sites no longer have access, so formstash is not recording there. Enable them again from the popup or below.');
  }
  render();
};

async function drawSettings() {
  $('#suggest').checked = await FS.suggestOn();
  enabledSites = await FS.sites();
  const never = await FS.never();
  $('#never').replaceChildren(
    ...(never.length ? [el('span', {}, 'Never suggested on:')] : []),
    ...never.map((o) =>
      el(
        'span',
        { className: 'chip' },
        new URL(o).host,
        button('✕', () => FS.setNever(o, false).then(render), { className: 'icon', title: 'Suggest on this site again' }),
      ),
    ),
  );
}

async function draw() {
  await drawSettings();
  const sessions = await FS.list();
  const byOrigin = new Map();
  for (const s of sessions) {
    if (!byOrigin.has(s.origin)) byOrigin.set(s.origin, []);
    byOrigin.get(s.origin).push(s);
  }
  const live = await liveIds([...byOrigin.keys()]);
  const n = sessions.length;
  $('#count').textContent = n ? `${n} saved session${n > 1 ? 's' : ''} on ${byOrigin.size} site${byOrigin.size > 1 ? 's' : ''}` : '';

  // Keep open the field lists that were open.
  const open = new Set([...document.querySelectorAll('li[data-id] details[open]')].map((d) => d.closest('li').dataset.id));
  const sections = await Promise.all([...byOrigin].map(([origin, list]) => siteSection(origin, list, live)));
  $('#sites').replaceChildren(
    ...(sections.length ? sections : [el('p', { className: 'empty' }, 'Nothing saved yet. Enable formstash on a site and fill a form.')]),
  );
  for (const li of document.querySelectorAll('li[data-id]')) {
    if (open.has(li.dataset.id)) li.querySelector('details').open = true;
  }
}

// Follow changes made elsewhere (pages saving, the popup), but not while a
// bookmark name is typed or a delete waits for its answer here.
let timer;
const busy = () => document.activeElement?.matches('input') || document.querySelector('.ask');
const later = () => {
  clearTimeout(timer);
  timer = setTimeout(() => (busy() ? later() : render()), 500);
};
chrome.storage.onChanged.addListener(later);
chrome.permissions.onAdded.addListener(later);
chrome.permissions.onRemoved.addListener(later);

render();
