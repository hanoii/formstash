// Session rows shared by the popup and the sessions page. Needs lib.js (FS)
// loaded first as a classic script.

export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

export const button = (label, onclick, props = {}) => el('button', { textContent: label, onclick, ...props });

// Enable a site: Chrome's access to it (asked for if needed, so call this
// from a click), and the site in the list.
export async function enableSite(origin) {
  const origins = [origin + '/*'];
  const ok = (await chrome.permissions.contains({ origins })) || (await chrome.permissions.request({ origins }));
  if (ok) await FS.setSite(origin, true);
  return ok;
}

// Disable a site, and give back the access to it unless "suggest" needs it.
export async function disableSite(origin) {
  await FS.setSite(origin, false);
  if (!(await FS.suggestOn())) await chrome.permissions.remove({ origins: [origin + '/*'] }).catch(() => {});
}

// One session: bookmark, name, lock, then its actions.
//   opts.live      id of the session the open tab is recording, if any
//   opts.restore   async function, or null to hide the button
//   opts.restoreLabel, opts.restoreTitle
//   opts.details   add a "Fields and steps" view
//   ctx.render     redraw after a change; ctx.note(text) shows a message
export function sessionItem(s, opts, ctx) {
  const { starred, locked, name } = s.meta;
  const clicks = s.events.filter((e) => e.t === 'click').length;
  const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
  const summary = `${FS.time(s.updated)} · ${count(FS.fieldCount(s), 'field')}, ${count(clicks, 'click')}`;
  const li = el('li', { className: locked ? 'locked' : '' });
  li.dataset.id = s.id;

  // A bookmark's title is its name, edited in place; otherwise the summary.
  let title;
  if (starred) {
    // Saved on every keystroke: the popup may close at any moment.
    title = el('input', {
      className: 'name',
      placeholder: 'Name this bookmark',
      value: name || '',
      oninput: (e) => FS.setMeta(s.id, { name: e.target.value.trim() }),
    });
  } else {
    title = el('span', { className: 'when', title: s.url }, summary);
  }

  const top = el(
    'div',
    { className: 'top' },
    button(starred ? '★' : '☆', () => FS.setMeta(s.id, { starred: !starred }).then(ctx.render), {
      className: 'icon star',
      title: starred ? 'Remove bookmark' : 'Bookmark: keep it and give it a name',
    }),
    title,
    button('🔒', () => FS.setMeta(s.id, { locked: !locked }).then(ctx.render), {
      className: 'icon lock' + (locked ? ' on' : ''),
      title: locked
        ? 'Locked: never changed or deleted. Restoring it makes a new session. Click to unlock.'
        : 'Lock: keep it exactly as it is',
    }),
  );

  const live = s.id === opts.live && el('span', { className: 'live', textContent: '● recording now' });
  const where = s.path + (s.title ? ' · ' + s.title : '');
  const meta = el('div', { className: 'meta', title: s.url }, starred ? summary + ' · ' + where : where, live);

  const actions = el('div', { className: 'actions' });
  const showActions = () =>
    actions.replaceChildren(
      ...[
        opts.restore &&
          button(
            opts.restoreLabel || 'Restore',
            async () => {
              try {
                await opts.restore();
              } catch (err) {
                ctx.note('Could not restore: ' + err.message);
              }
            },
            { className: 'primary', title: opts.restoreTitle || '' },
          ),
        button('Copy JSON', async () => {
          await navigator.clipboard.writeText(JSON.stringify(s, null, 2));
          ctx.note('Copied.');
        }),
        // The session a page is recording would only come back with the next
        // keystroke (without its files): pause or disable the site first.
        button('Delete', confirmDelete, {
          disabled: Boolean(locked || live),
          title: locked ? 'Unlock it to delete it' : live ? 'Being recorded: pause or disable the site to delete it' : '',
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
            ctx.render();
          } catch (err) {
            ctx.note(err.message);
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
  if (opts.details) li.append(details(s));
  return li;
}

// A heading with "Delete all": every unlocked, unbookmarked session in
// `list`, except those being recorded (`live`, a Set of ids). Asks first.
// `idle()` gives the heading's own content.
export function deleteAllHeading(h, idle, list, onDelete, live = new Set()) {
  const loose = list.filter((s) => !s.meta.starred && !s.meta.locked && !live.has(s.id)).length;
  const kept = list.some((s) => live.has(s.id)) ? ', and so does the one being recorded' : '';
  const show = () =>
    h.replaceChildren(
      ...[
        ...idle(),
        loose > 0 &&
          button('Delete all', ask, { className: 'small', title: 'Delete every session here except bookmarked and locked ones' }),
      ].filter(Boolean),
    );
  function ask() {
    h.replaceChildren(
      el('span', { className: 'ask' }, `Delete ${loose} session${loose > 1 ? 's' : ''}? Bookmarked and locked ones stay${kept}.`),
      button('Delete', onDelete, { className: 'small danger' }),
      button('Cancel', show, { className: 'small' }),
    );
  }
  show();
  return h;
}

// ------------------------------------------------------------ fields and steps

// A field's name for people: the label recorded with it, else its key made
// readable ("id:txtName" -> "txtName", "name:email:1" -> "email #2").
export function fieldName(s, k) {
  if (s.labels?.[k]) return s.labels[k];
  const [kind, ...rest] = k.split(':');
  if (kind === 'name') {
    const i = Number(rest.pop());
    return rest.join(':') + (i > 0 ? ` #${i + 1}` : '');
  }
  if (kind === 'path') return rest.join(':').split(' > ').pop();
  return rest.join(':');
}

export function valueText(v) {
  if (!v) return '';
  if (v.tooLarge) return `${v.tooLarge.join(', ')} (too large to keep)`;
  if (v.files) return v.files.map((f) => f.name).join(', ') || '(no file)';
  if (v.n) return v.n.map((n) => n.replace(/:\d+$/, '')).join(', ');
  if ('c' in v) return v.c ? '☑ checked' : '☐ not checked';
  if (v.m) return v.m.join(', ');
  if ('h' in v) return v.x;
  if (v.v == null) return '(none)';
  if (!v.x || v.x === v.v) return v.v;
  return v.v ? `${v.x} (${v.v})` : v.x; // a select: its text, then its value
}

// Built when opened: a session can hold many fields.
function details(s) {
  const box = el('details', { className: 'details' }, el('summary', {}, 'Fields and steps'));
  box.addEventListener('toggle', () => {
    if (box.children.length > 1) return;
    const fields = Object.entries(s.values || {});
    // Fields sharing a name (repeated rows) are numbered in page order.
    const names = fields.map(([k]) => fieldName(s, k));
    const total = {}, nth = {};
    for (const n of names) total[n] = (total[n] || 0) + 1;
    const rows = fields.map(([k, v], i) => {
      const n = names[i];
      const shown = total[n] > 1 ? `${n} #${(nth[n] = (nth[n] || 0) + 1)}` : n;
      return el('tr', {}, el('th', { title: k }, shown), el('td', {}, valueText(v) || ' '));
    });
    const steps = s.events
      .filter((e) => e.t === 'click')
      .map((e) =>
        el(
          'li',
          {},
          `Click “${e.d.text || e.d.id || e.d.tag}”`,
          e.sends &&
            el(
              'span',
              { className: 'sends', title: String(e.sends) },
              e.sends === 'pending' ? ' · not checked before the page closed: restore asks first' : ' · sent data: restore asks first',
            ),
        ),
      );
    box.append(
      fields.length ? el('table', {}, ...rows) : el('p', {}, 'No fields saved.'),
      steps.length > 0 && el('h3', {}, 'Clicks replayed in order'),
      steps.length > 0 && el('ol', {}, ...steps),
    );
  });
  return box;
}
