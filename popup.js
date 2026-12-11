const $ = (s) => document.querySelector(s);
// `?tab=<id>` aims the popup at another tab, for tests opening it as a page.
const tabParam = Number(new URLSearchParams(location.search).get('tab'));
const [tab] = tabParam ? [await chrome.tabs.get(tabParam)] : await chrome.tabs.query({ active: true, currentWindow: true });

let origin = null;
try {
  const url = new URL(tab.url);
  if (url.protocol === 'http:' || url.protocol === 'https:') origin = url.origin;
} catch {}
const pattern = origin + '/*';

function note(text) {
  $('#note').hidden = !text;
  $('#note').textContent = text || '';
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

const button = (label, onclick, props = {}) => el('button', { textContent: label, onclick, ...props });

// Make sure the content script runs in the tab, e.g. one opened before the
// site was enabled.
async function ensureContent() {
  try {
    await chrome.tabs.sendMessage(tab.id, { fs: 'ping' });
  } catch {
    const res = await chrome.runtime.sendMessage({ fs: 'inject', tabId: tab.id });
    if (!res?.ok) throw new Error(res?.error || 'could not start on this page');
  }
}

// The session the page in this tab is recording right now, if any.
async function liveId() {
  try {
    return (await chrome.tabs.sendMessage(tab.id, { fs: 'current' }))?.id;
  } catch {
    return null;
  }
}

function sessionItem(s, { enabled, live }) {
  const { starred, locked, name } = s.meta;
  const clicks = s.events.filter((e) => e.t === 'click').length;
  const summary = `${FS.time(s.updated)} · ${FS.fieldCount(s)} fields, ${clicks} clicks`;
  const li = el('li', { className: locked ? 'locked' : '' });

  // A bookmark's title is its name, edited in place; otherwise the summary.
  let title;
  if (starred) {
    let timer;
    title = el('input', {
      className: 'name',
      placeholder: 'Name this bookmark',
      value: name || '',
      oninput: (e) => {
        clearTimeout(timer);
        timer = setTimeout(() => FS.setMeta(s.id, { name: e.target.value.trim() }), 300);
      },
    });
  } else {
    title = el('span', { className: 'when', title: s.url }, summary);
  }

  const top = el(
    'div',
    { className: 'top' },
    button(starred ? '★' : '☆', () => FS.setMeta(s.id, { starred: !starred }).then(render), {
      className: 'icon star',
      title: starred ? 'Remove bookmark' : 'Bookmark: keep it and give it a name',
    }),
    title,
    button('🔒', () => FS.setMeta(s.id, { locked: !locked }).then(render), {
      className: 'icon lock' + (locked ? ' on' : ''),
      title: locked
        ? 'Locked: never changed or deleted. Restoring it makes a new session. Click to unlock.'
        : 'Lock: keep it exactly as it is',
    }),
  );

  const live_ = s.id === live && el('span', { className: 'live', textContent: '● recording now' });
  const where = s.path + (s.title ? ' · ' + s.title : '');
  const meta = el('div', { className: 'meta', title: s.url }, starred ? summary + ' · ' + where : where, live_);

  const actions = el('div', { className: 'actions' });
  const showActions = () =>
    actions.replaceChildren(
      ...[
        enabled &&
          button(
            'Restore',
            async () => {
              try {
                await ensureContent();
                await chrome.tabs.sendMessage(tab.id, { fs: 'restore', id: s.id });
                window.close();
              } catch (err) {
                note('Could not restore: ' + err.message);
              }
            },
            { className: 'primary' },
          ),
        button('Copy JSON', async () => {
          await navigator.clipboard.writeText(JSON.stringify(s, null, 2));
          note('Copied.');
        }),
        button('Delete', confirmDelete, {
          disabled: Boolean(locked),
          title: locked ? 'Unlock it to delete it' : '',
        }),
      ].filter(Boolean),
    );
  function confirmDelete() {
    actions.replaceChildren(
      el('span', { className: 'ask', textContent: 'Delete this session?' }),
      button(
        'Delete',
        async () => {
          try {
            await FS.remove(s.id);
            render();
          } catch (err) {
            note(err.message);
            showActions();
          }
        },
        { className: 'danger' },
      ),
      button('Cancel', showActions),
    );
  }
  showActions();

  li.append(top, meta, actions);
  return li;
}

// The "Recent" heading, with Delete all: every session listed there except
// locked ones (bookmarks are listed apart). Asks first.
function recentHeading(recent, titled) {
  const loose = recent.filter((s) => !s.meta.locked).length;
  const h = el('h2', { className: 'bar' });
  const idle = () =>
    h.replaceChildren(
      ...[
        el('span', {}, titled ? 'Recent' : ''),
        loose > 0 && button('Delete all', ask, { className: 'small', title: 'Delete every session here except bookmarked and locked ones' }),
      ].filter(Boolean),
    );
  function ask() {
    h.replaceChildren(
      el('span', { className: 'ask' }, `Delete ${loose} session${loose > 1 ? 's' : ''}? Bookmarked and locked ones stay.`),
      button(
        'Delete',
        async () => {
          await FS.removeLoose(origin);
          render();
        },
        { className: 'small danger' },
      ),
      button('Cancel', idle, { className: 'small' }),
    );
  }
  idle();
  return h;
}

async function render() {
  if (!origin) {
    $('#host').textContent = '';
    return note('formstash works only on web pages.');
  }
  $('#host').textContent = new URL(origin).host;

  const enabled = await chrome.permissions.contains({ origins: [pattern] });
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
    if (enabled) await chrome.permissions.remove({ origins: [pattern] });
    else await chrome.permissions.request({ origins: [pattern] });
    render();
  };

  const sessions = await FS.list(origin);
  const live = enabled ? await liveId() : null;
  const starred = sessions.filter((s) => s.meta.starred);
  const recent = sessions.filter((s) => !s.meta.starred);
  const section = (heading, list) =>
    list.length && [heading, el('ul', {}, ...list.map((s) => sessionItem(s, { enabled, live })))];

  $('#sessions').replaceChildren(
    ...[
      section(el('h2', {}, 'Bookmarked'), starred),
      section(recentHeading(recent, starred.length > 0), recent),
    ]
      .flat()
      .filter(Boolean),
  );

  if (!enabled) note('Not recording here. Enable to start saving forms on this site.');
  else if (!sessions.length) note('Nothing saved yet. Fill a form and it is saved as you type.');
  else note('');
}

render();
