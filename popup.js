import { el, button, sessionItem, deleteAllHeading, enableSite, disableSite } from './ui.js';

const $ = (s) => document.querySelector(s);
// `?tab=<id>` aims the popup at another tab, for tests opening it as a page.
const tabParam = Number(new URLSearchParams(location.search).get('tab'));
const [tab] = tabParam ? [await chrome.tabs.get(tabParam)] : await chrome.tabs.query({ active: true, currentWindow: true });

let origin = null;
try {
  const url = new URL(tab.url);
  if (url.protocol === 'http:' || url.protocol === 'https:') origin = url.origin;
} catch {}

function note(text) {
  $('#note').hidden = !text;
  $('#note').textContent = text || '';
}

// Make sure the content script runs in the tab, e.g. one opened before the
// site was enabled.
async function ensureContent() {
  if ((await FS.askTab(tab.id, { fs: 'ping' }))?.ok) return;
  const res = await chrome.runtime.sendMessage({ fs: 'inject', tabId: tab.id });
  if (!res?.ok) throw new Error(res?.error || 'could not start on this page');
}

// The session the page in this tab is recording right now, if any.
async function liveId() {
  return (await FS.askTab(tab.id, { fs: 'current' }))?.id;
}

// The "Recent" heading, with Delete all for the sessions listed there.
function recentHeading(recent, titled, live) {
  const keep = live ? [live] : [];
  return deleteAllHeading(
    el('h2', { className: 'bar' }),
    () => [el('span', {}, titled ? 'Recent' : '')],
    recent,
    async () => {
      await FS.removeLoose(origin, keep);
      render();
    },
    new Set(keep),
  );
}

const ctx = { note, render: () => render() };
const restore = (s) => async () => {
  await ensureContent();
  await chrome.tabs.sendMessage(tab.id, { fs: 'restore', id: s.id });
  window.close();
};

// Closing the popup before the page opens would cancel it.
$('#all').onclick = async () => {
  await chrome.runtime.openOptionsPage();
  window.close();
};

async function render() {
  if (!origin) {
    $('#host').textContent = '';
    return note('formstash works only on web pages.');
  }
  $('#host').textContent = new URL(origin).host;

  const enabled = await FS.enabled(origin);
  const toggle = $('#toggle');
  toggle.hidden = false;
  toggle.textContent = enabled ? 'Disable' : 'Enable on this site';
  toggle.className = enabled ? '' : 'primary';
  const paused = enabled && (await FS.isPaused(origin));
  const pause = $('#pause');
  pause.textContent = paused ? 'Resume' : 'Pause';
  pause.className = paused ? 'primary' : '';
  pause.title = paused
    ? 'Start saving again. The open page is saved as it is now.'
    : 'Stop saving on this site. Restoring still works.';
  pause.onclick = async () => {
    await FS.setPaused(origin, !paused);
    render();
  };
  // Paused is shown as a bar right under the header, with its own Resume.
  $('#paused').hidden = !paused;
  pause.hidden = !enabled || paused;
  $('#resume').onclick = pause.onclick;
  toggle.onclick = async () => {
    if (enabled) await disableSite(origin);
    else await enableSite(origin);
    render();
  };

  const sessions = await FS.list(origin);
  // Being recorded: not while paused, when nothing is saved.
  const live = enabled && !paused ? await liveId() : null;
  const starred = sessions.filter((s) => s.meta.starred);
  const recent = sessions.filter((s) => !s.meta.starred);
  const section = (heading, list) =>
    list.length && [heading, el('ul', {}, ...list.map((s) => sessionItem(s, { live, restore: enabled && s.id !== live && restore(s) }, ctx)))];

  $('#sessions').replaceChildren(
    ...[
      section(el('h2', {}, 'Bookmarked'), starred),
      section(recentHeading(recent, starred.length > 0, live), recent),
    ]
      .flat()
      .filter(Boolean),
  );

  if (!enabled) note('Not recording here. Enable to start saving forms on this site.');
  else if (!sessions.length) note('Nothing saved yet. Fill a form and it is saved as you type.');
  else note('');
}

render();
