// formstash content script: records what you do in a page's forms and
// replays it on request. On a site the user enabled it records ('record').
// With "suggest" on, it also runs on every other site, where it only
// watches ('watch'): the same timeline, kept in memory and never saved,
// until the user starts filling a long form and chooses to record the site.
// Then everything since the page loaded is saved.
(() => {
  // A copy left from before an extension restart is cut off: it steps aside
  // for this one. A live copy (injected twice) keeps the page.
  if (window.__formstash) {
    if (window.__formstashAlive?.() !== false) return;
    window.__formstashStop?.();
  }
  window.__formstash = true;

  // ---------------------------------------------------------------- basics

  const root = document.documentElement;
  // The hook sees every request only when it ran before the page's own
  // scripts ('1'); added to a page already running it is 'late'.
  const hookOn = () => root.dataset.fsHook === '1';
  const hookHere = () => Boolean(root.dataset.fsHook);
  const reqTotal = () => Number(root.dataset.fsTotal || 0);
  const reqPending = () => Number(root.dataset.fsPending || 0);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const alive = () => Boolean(chrome.runtime?.id);
  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

  const visible = (el) => Boolean(el && el.isConnected && el.getClientRects().length);
  const label = (el) =>
    norm(el.innerText || el.value || el.getAttribute('aria-label') || el.title || '').slice(0, 80);
  const idUnique = (id) => document.querySelectorAll('#' + CSS.escape(id)).length === 1;

  // What a person would call a field, for the sessions page: its label, else
  // its accessible name or placeholder, else its name. A radio group is named
  // by its fieldset's legend.
  function fieldLabel(el) {
    const text = (n) => norm(n?.innerText || n?.textContent).replace(/\s*[*:]+$/, '');
    if (el.type === 'radio') return text(el.closest('fieldset')?.querySelector('legend')) || el.name;
    const by = el.getAttribute('aria-labelledby');
    const named =
      text(el.labels?.[0]) ||
      el.getAttribute('aria-label') ||
      (by && by.split(/\s+/).map((id) => text(document.getElementById(id))).join(' ')) ||
      el.placeholder ||
      el.title ||
      el.name ||
      el.id;
    return norm(named).slice(0, 80);
  }

  function cssPath(el) {
    const parts = [];
    while (el && el.nodeType === 1 && el !== root) {
      if (el.id && idUnique(el.id)) {
        parts.unshift('#' + CSS.escape(el.id));
        break;
      }
      let i = 1;
      for (let s = el.previousElementSibling; s; s = s.previousElementSibling) {
        if (s.tagName === el.tagName) i++;
      }
      parts.unshift(`${el.tagName.toLowerCase()}:nth-of-type(${i})`);
      el = el.parentElement;
    }
    return parts.join(' > ');
  }

  // ---------------------------------------------------------------- fields

  // Never stored: secrets, card data, and controls that carry no user input.
  const SKIP_TYPES = new Set(['password', 'hidden', 'submit', 'button', 'reset', 'image']);
  const SENSITIVE =
    /cvv|cvc|csc|cvn|card.?num|cc.?num|card.?exp|cc.?exp|exp.?(month|year|mm|yy)|security.?code|cardholder|passw|pwd|senha|contrase/i;
  const TEXT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'number', '']);
  const MAX_FILE_BYTES = 10 * 1024 * 1024;

  // A password field stays excluded after a "show password" toggle makes it
  // a text field. Some toggles put a new text field in its place instead:
  // that one is excluded by sharing the password field's name or id, or by
  // holding what was typed as the password (compared in memory only).
  // A text field the page masks itself (CSS text-security) counts as a
  // password field.
  const wasSecret = new WeakSet();
  const secretNames = new Set(); // 'n:<name>', 'i:<id>'
  const secretValues = new Map(); // password field -> its latest value
  // `lookAlike`: a field taken for one by its value. Its own value is not
  // compared against, so that one wrong guess does not spread to others.
  function noteSecret(el, lookAlike = false) {
    wasSecret.add(el);
    if (el.name) secretNames.add('n:' + el.name);
    if (el.id) secretNames.add('i:' + el.id);
    if (!lookAlike) secretValues.set(el, el.value);
  }
  const isSecret = (v) => typeof v === 'string' && [...secretValues.values()].some((s) => s.length >= 4 && v === s);
  const holdsSecret = (v) =>
    isSecret(v) || (typeof v === 'string' && [...secretValues.values()].some((s) => s.length >= 6 && v.includes(s)));
  // A card number, whatever the field is called: 13 to 19 digits (spaces
  // and dashes allowed) that pass the Luhn check cards use.
  function cardLike(v) {
    if (typeof v !== 'string' || !/^[\d\s-]+$/.test(v)) return false;
    const d = v.replace(/\D/g, '');
    if (d.length < 13 || d.length > 19) return false;
    let sum = 0;
    for (let i = 0; i < d.length; i++) {
      let n = +d[d.length - 1 - i];
      if (i % 2) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
      sum += n;
    }
    return sum % 10 === 0;
  }
  const masked = (el) =>
    (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && (getComputedStyle(el).webkitTextSecurity || 'none') !== 'none';

  function eligible(el) {
    if (el.type === 'password' || masked(el)) noteSecret(el);
    if (wasSecret.has(el)) return false;
    if ((el.name && secretNames.has('n:' + el.name)) || (el.id && secretNames.has('i:' + el.id))) return false;
    if (el.disabled || el.readOnly) return false;
    if (el.tagName === 'INPUT' && SKIP_TYPES.has(el.type)) return false;
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (ac.includes('cc-') || ac.includes('password')) return false;
    if (SENSITIVE.test(el.name || '') || SENSITIVE.test(el.id || '')) return false;
    // A widget's own filter box (select2, Choices, tom-select): typing there
    // only narrows a list, and what is picked is saved in the field it serves.
    // It exists only while the list is open, so restore could not find it.
    const filter = el.type === 'search' || el.getAttribute('role') === 'searchbox' || el.getAttribute('aria-autocomplete') === 'list';
    if (el.tagName === 'INPUT' && filter && !el.name && !el.id) return false;
    return true;
  }

  function kindOf(el) {
    if (el.isContentEditable) return 'rich';
    if (el.tagName === 'SELECT') return el.multiple ? 'select-multiple' : 'select-one';
    if (el.tagName === 'TEXTAREA') return 'text';
    if (el.type === 'checkbox' || el.type === 'radio' || el.type === 'file') return el.type;
    return 'text';
  }

  // Every eligible field in the page, keyed so the same field gets the same
  // key after a reload: its id, else name plus position, else a DOM path.
  function collect() {
    const fields = new Map();
    const nameSeen = new Map();
    const radios = new Map(); // name -> form -> group
    const keyFor = (el) => {
      if (el.id && idUnique(el.id)) return 'id:' + el.id;
      if (el.name) {
        const n = nameSeen.get(el.name) || 0;
        nameSeen.set(el.name, n + 1);
        return `name:${el.name}:${n}`;
      }
      return 'path:' + cssPath(el);
    };

    for (const el of document.querySelectorAll('input, select, textarea, [contenteditable]')) {
      if (el.closest('formstash-ui')) continue;
      if (el.hasAttribute('contenteditable')) {
        // Only the outermost editable element of an editor.
        if (!el.isContentEditable || el.parentElement?.isContentEditable) continue;
      } else if (!eligible(el)) continue;

      const kind = kindOf(el);
      if (kind === 'radio' && el.name) {
        // A group is its name within its form; the same name in two forms
        // makes two groups.
        const byForm = radios.get(el.name) || new Map();
        radios.set(el.name, byForm);
        if (!byForm.has(el.form)) byForm.set(el.form, { kind, els: [] });
        byForm.get(el.form).els.push(el);
      } else {
        fields.set(keyFor(el), { kind, els: [el] });
      }
    }
    for (const [name, byForm] of radios) {
      let n = 0;
      for (const group of byForm.values()) fields.set(byForm.size > 1 ? `radio:${name}:${n++}` : 'radio:' + name, group);
    }
    return fields;
  }

  function read({ kind, els }) {
    const el = els[0];
    switch (kind) {
      case 'radio': {
        const on = els.find((r) => r.checked);
        return { v: on ? on.value : null };
      }
      case 'checkbox':
        return { c: el.checked };
      case 'select-one': {
        const o = el.selectedOptions[0];
        return { v: el.value, x: o ? norm(o.text) : '' };
      }
      case 'select-multiple':
        return { m: [...el.selectedOptions].map((o) => o.value) };
      case 'rich':
        return { h: el.innerHTML, x: norm(el.innerText) };
      case 'file':
        return { n: [...el.files].map((f) => f.name + ':' + f.size) };
      default:
        return { v: el.value };
    }
  }

  // Whether a field still holds what the page's HTML put there.
  function isDefault({ kind, els }) {
    const el = els[0];
    switch (kind) {
      case 'radio':
        return els.every((r) => r.checked === r.defaultChecked);
      case 'checkbox':
        return el.checked === el.defaultChecked;
      case 'select-one':
      case 'select-multiple': {
        const opts = [...el.options];
        if (opts.some((o) => o.defaultSelected)) return opts.every((o) => o.selected === o.defaultSelected);
        return kind === 'select-one' ? el.selectedIndex <= 0 : !opts.some((o) => o.selected);
      }
      case 'rich':
      case 'file':
        return true;
      default:
        return el.value === el.defaultValue;
    }
  }

  // ---------------------------------------------------------------- recording

  const session = {
    id: crypto.randomUUID(),
    origin: location.origin,
    path: location.pathname,
    url: location.href,
    title: document.title,
    started: Date.now(),
    updated: Date.now(),
    events: [], // { t: 'set', k, v } and { t: 'click', d, sends }
    values: {}, // latest value per field key
    labels: {}, // field key -> what the page calls it, for display only
  };
  const seen = new Map(); // field key -> JSON of the last value seen

  function touch() {
    session.updated = Date.now();
    scheduleSave();
  }

  function recordSet(k, v, el) {
    // A single-page app may have changed address since the script started:
    // the session belongs to the page where the first value was set.
    if (!session.events.some((e) => e.t === 'set')) {
      session.path = location.pathname;
      session.url = location.href;
      session.title = document.title;
    }
    session.values[k] = v;
    if (el && !session.labels[k]) session.labels[k] = fieldLabel(el);
    const last = session.events[session.events.length - 1];
    if (last && last.t === 'set' && last.k === k) last.v = v; // typing: keep the final value
    else session.events.push({ t: 'set', k, v });
    touch();
  }

  // Compare every field with what was seen before. Polling, not only events,
  // catches values that widgets set from script (select2, date pickers, masks).
  function scan() {
    if (!alive()) return teardown();
    for (const el of document.querySelectorAll('input[type=password]')) noteSecret(el);
    for (const [k, f] of collect()) {
      if (f.kind === 'file') continue; // recorded by onFileChange
      const v = read(f);
      if (f.kind === 'text' && cardLike(v.v)) {
        // Excluded from now on, and the digits typed on the way are taken back.
        noteSecret(f.els[0], true);
        forgetField(k);
        continue;
      }
      if (holdsSecret(v?.v)) {
        // Holding exactly the password, it is the password shown: excluded
        // from now on, so a correction typed into it is not saved either.
        if (f.kind === 'text' && isSecret(v.v)) noteSecret(f.els[0], true);
        seen.delete(k); // recorded afresh if it stops holding it
        continue;
      }
      const json = JSON.stringify(v);
      const prev = seen.get(k);
      if (prev === json) continue;
      seen.set(k, json);
      if (prev === undefined && isDefault(f)) continue; // first sight, untouched
      recordSet(k, v, f.els[0]);
    }
    forgetSecrets();
  }

  function forgetField(k) {
    const events = session.events.filter((e) => e.k !== k);
    seen.delete(k);
    if (!(k in session.values) && events.length === session.events.length) return;
    delete session.values[k];
    delete session.labels[k];
    session.events = events;
    touch();
  }

  // Take back what was recorded before it turned out to be a password: a
  // field typed into in the clear and then made a password field, or
  // replaced by one, is no longer among the fields scanned.
  function forgetSecrets() {
    if (!secretValues.size) return;
    const gone = Object.keys(session.values).filter((k) => holdsSecret(session.values[k].v));
    const kept = session.events.filter((e) => e.t !== 'set' || !(gone.includes(e.k) || holdsSecret(e.v?.v)));
    if (!gone.length && kept.length === session.events.length) return;
    for (const k of gone) {
      delete session.values[k];
      delete session.labels[k];
      seen.delete(k);
    }
    session.events = kept;
    touch(); // the saved copy too
  }

  let scanTimer;
  const scanSoon = () => {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 150);
  };

  async function onFileChange(e) {
    const el = e.target;
    if (!(el instanceof HTMLInputElement) || el.type !== 'file' || !eligible(el)) return;
    const entry = [...collect()].find(([, f]) => f.els[0] === el);
    if (!entry) return;
    const files = [...el.files];
    const total = files.reduce((n, f) => n + f.size, 0);
    if (total > MAX_FILE_BYTES) {
      // Kept as "too large", so restore does not bring back an older file
      // and names the field instead.
      recordSet(entry[0], { files: [], tooLarge: files.map((f) => f.name) }, el);
      return;
    }
    const read = (f) =>
      new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(r.error);
        r.readAsDataURL(f);
      });
    const data = await Promise.all(files.map(read));
    const stored = files.map((f, i) => {
      const ref = crypto.randomUUID();
      heldFiles.set(FS.FILE + ref, data[i]);
      return { name: f.name, type: f.type, lastModified: f.lastModified, ref };
    });
    recordSet(entry[0], { files: stored }, el);
    // A pick it replaced, and not saved yet, is dropped now: watching or
    // paused, nothing is saved for a long while.
    const used = new Set(FS.fileKeys(session));
    for (const k of heldFiles.keys()) if (!used.has(k)) heldFiles.delete(k);
  }
  // A picked file's bytes stay in memory until the session is saved, and are
  // written with it: watching or paused, nothing is stored.
  const heldFiles = new Map(); // storage key -> data URL

  // Clicks on buttons and links are recorded too, because they are what
  // builds dynamic parts of a form (add a row, next step). A click is marked
  // `sends` when, while it is watched, it submitted a form, left the page, or
  // started a request carrying what the user typed. Restore never replays
  // those on its own. Requests that carry none of it (loading a list of
  // countries, even by POST) do not count.
  //
  // A click is watched from the moment it happens until a moment after the
  // last request it started has ended (at most CLICK_MAX), or until the next
  // click if it started none. Until then it is stored as `sends: 'pending'`,
  // which restore treats as sending: a page that closes before the click is
  // cleared leaves it marked.
  const CLICKABLE =
    'button, a[href], input[type=button], input[type=submit], input[type=image], [role=button]';
  const CLICK_WINDOW = 1500;
  const CLICK_MAX = 15000;
  const watched = new Set(); // { ev, at, until, reqs: Set of request ids in flight }
  const recent = []; // the last clicks, { ev, at }, to find a double click

  function mark(c, why) {
    if (c.ev.sends && c.ev.sends !== 'pending') return;
    c.ev.sends = why;
    // A double click: the earlier click on the same control did the same.
    for (const r of recent) {
      if (r.ev !== c.ev && r.ev.d.path === c.ev.d.path && c.at - r.at <= CLICK_WINDOW && (!r.ev.sends || r.ev.sends === 'pending')) {
        r.ev.sends = why;
      }
    }
    touch();
  }
  const markWatched = (why) => {
    closeWatches(); // a watch that ran out is over, even if not cleared yet
    watched.forEach((c) => mark(c, why));
  };

  // Clear the clicks whose watch is over and that sent nothing.
  function closeWatches(force = false) {
    const now = Date.now();
    for (const c of watched) {
      const quiet = now > c.until && c.reqs.size === 0;
      if (!force && !quiet && now - c.at < CLICK_MAX) continue;
      watched.delete(c);
      if (c.ev.sends === 'pending') {
        c.ev.sends = false;
        touch();
      }
    }
  }

  // What the user has typed, to recognize it inside a request: saved values
  // plus whatever the page holds right now, card and password fields
  // included (compared in memory only, never stored). Each value also in the
  // forms a page often sends it in: line by line, JSON-escaped, digits only
  // (a masked phone). Three characters or more.
  const NOT_TYPED = '[type=hidden], [type=checkbox], [type=radio], [type=button], [type=submit], [type=reset], [type=image], [type=file]';
  function typedValues() {
    const raw = new Set();
    for (const v of Object.values(session.values)) {
      if (typeof v.v === 'string') raw.add(v.v.trim());
      if (v.h !== undefined) raw.add(v.x);
    }
    for (const el of document.querySelectorAll('input, textarea')) {
      if (!el.matches(NOT_TYPED) && el.value) raw.add(el.value.trim());
    }
    const out = new Set();
    for (const v of raw) {
      out.add(v);
      if (v.includes('\n')) {
        v.split('\n').forEach((line) => out.add(line.trim()));
        out.add(JSON.stringify(v).slice(1, -1));
      }
      const digits = v.replace(/\D/g, '');
      if (digits.length >= 6 && digits !== v) out.add(digits);
    }
    return [...out].filter((v) => v.length >= 3);
  }

  // Buttons that read like the last step of a form always pause on restore,
  // even when no request was seen (say validation stopped them last time).
  const FINAL_ACTION =
    /\b(pay|pag(ar|ue|o)|submit|send|enviar|confirm|conclu|finaliz|finish|checkout|buy|compra|order|pedido|save|salvar|guardar|reserv|book|place)/i;

  function carriesTypedData({ u, b }) {
    if (b === '[binary]' || b === '[form]') return true;
    if (!b && !u.includes('?')) return false;
    let hay = b + ' ' + u;
    try {
      hay += ' ' + decodeURIComponent(hay.replace(/\+/g, ' '));
    } catch {}
    return typedValues().some((v) => hay.includes(v) || hay.includes(encodeURIComponent(v)));
  }

  // Why a click is marked: the method and the site, never the address, which
  // may hold what was typed.
  function reason({ m, u }) {
    let host = '';
    try {
      host = new URL(u, location.href).host;
    } catch {}
    return `${m} to ${host || 'the site'}`;
  }

  function onRequest(e) {
    closeWatches();
    if (!watched.size) return;
    let req;
    try {
      req = JSON.parse(e.detail);
    } catch {
      return;
    }
    const now = Date.now();
    for (const c of watched) {
      c.reqs.add(req.i);
      c.until = Math.max(c.until, now + CLICK_WINDOW);
    }
    scan(); // make sure the latest typing is in session.values
    if (carriesTypedData(req)) markWatched(reason(req));
  }

  function onRequestDone(e) {
    const now = Date.now();
    for (const c of watched) {
      if (c.reqs.delete(Number(e.detail))) c.until = Math.max(c.until, now + CLICK_WINDOW);
    }
  }

  function onClick(e) {
    const el = e.target instanceof Element ? e.target.closest(CLICKABLE) : null;
    if (!el) return; // clicks inside our own banner are retargeted to its host
    scan(); // values first, so the timeline keeps their order
    // The next click ends the watch of the earlier ones that started nothing.
    for (const c of watched) if (!c.reqs.size) c.until = 0;
    closeWatches();
    const ev = {
      t: 'click',
      d: { id: el.id && idUnique(el.id) ? el.id : '', path: cssPath(el), text: label(el), tag: el.tagName.toLowerCase() },
      sends: 'pending',
    };
    if (FINAL_ACTION.test(ev.d.text)) ev.sends = 'looks like a final action';
    else if (!hookOn()) ev.sends = hookHere() ? 'unknown: formstash joined this page late' : 'unknown: request hook missing';
    session.events.push(ev);
    const now = Date.now();
    watched.add({ ev, at: now, until: now + CLICK_WINDOW, reqs: new Set() });
    recent.push({ ev, at: now });
    if (recent.length > 10) recent.shift();
    touch();
  }

  let saveTimer;
  let pruned = false;
  let stored = false; // this session is in storage
  let stopped = false;

  // Paused from the popup: keep following the page, save nothing. Resuming
  // saves this page's session as it is by then.
  const pausedKey = 'fs:p:' + location.origin;
  let paused = true; // until the stored value is read
  let mode = 'start'; // then 'record' or 'watch'
  const pauseRead = Promise.all([FS.isPaused(location.origin), FS.sites(), FS.never(), FS.suggestOn()]).then(
    ([p, sites, never, suggest]) => {
      paused = p;
      if (sites.includes(location.origin)) mode = 'record';
      else if (suggest && !never.includes(location.origin)) mode = 'watch';
      else teardown(); // not for this site (yet another copy, or just turned off)
    },
    () => teardown(),
  );
  // Locked from the popup while still recording: kept as it is, and what
  // follows goes to a copy. Followed here so a save needs no lookup first.
  let locked = false;
  const announce = () => mode === 'record' && chrome.runtime.sendMessage({ fs: 'active', paused }).catch(() => {}); // the icon's badge
  function onStorage(changes, area) {
    if (area !== 'local') return;
    if (FS.META + session.id in changes) locked = Boolean(changes[FS.META + session.id].newValue?.locked);
    if (!(pausedKey in changes)) return;
    paused = Boolean(changes[pausedKey].newValue);
    announce();
    if (!paused) scheduleSave();
  }
  chrome.storage.onChanged.addListener(onStorage);
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 400);
  }
  // Writes at once, without awaiting anything first: when the page is
  // closing, only a write started right away gets done.
  function saveNow() {
    clearTimeout(saveTimer);
    if (stopped) return;
    if (!alive()) return teardown();
    if (paused || mode !== 'record') return; // also while not read yet
    if (!session.events.some((e) => e.t === 'set')) {
      // Nothing typed yet. Or all of it was taken back as a password: the
      // saved copy goes too.
      if (stored && !locked) chrome.storage.local.remove(FS.PREFIX + session.id).catch(() => {});
      stored = false;
      return;
    }
    if (locked) {
      session.copyOf = session.id;
      session.id = crypto.randomUUID();
      locked = false;
    }
    const files = {};
    for (const k of FS.fileKeys(session)) if (heldFiles.has(k)) files[k] = heldFiles.get(k);
    heldFiles.clear(); // the rest were replaced by a later pick
    FS.save(session, files).catch((err) => console.warn('formstash: save failed', err));
    stored = true;
    if (!pruned) {
      pruned = true;
      FS.prune(session.origin).catch(() => {});
    }
  }
  pauseRead.then(scheduleSave);

  const listeners = [
    ['input', scanSoon],
    ['input', maybeSuggest],
    ['change', scanSoon],
    ['change', onFileChange],
    ['keyup', scanSoon],
    ['focusout', scanSoon],
    ['click', onClick],
    ['submit', () => markWatched('form submit')],
    ['formstash:request', onRequest],
    ['formstash:done', onRequestDone],
  ];
  for (const [type, fn] of listeners) document.addEventListener(type, fn, true);
  // Leaving: beforeunload comes when a navigation starts, pagehide when the
  // page goes. A click still watched then navigated away.
  const leaving = () => {
    scan();
    markWatched('left the page');
    saveNow();
  };
  addEventListener('beforeunload', leaving);
  addEventListener('pagehide', leaving);
  const interval = setInterval(() => {
    scan();
    closeWatches();
  }, 1000);

  // The extension was reloaded or removed, or the site was disabled.
  function teardown() {
    stopped = true;
    window.__formstash = false; // enabling the site again starts a fresh copy
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.storage.onChanged.removeListener(onStorage);
    } catch {}
    clearTimeout(saveTimer);
    clearTimeout(scanTimer);
    clearInterval(interval);
    heldFiles.clear();
    for (const [type, fn] of listeners) document.removeEventListener(type, fn, true);
    removeEventListener('beforeunload', leaving);
    removeEventListener('pagehide', leaving);
    if (running) {
      running.stop = true;
      running.cancel?.();
    }
    ui.hide();
  }
  window.__formstashAlive = alive;
  window.__formstashStop = teardown;

  // ---------------------------------------------------------------- suggest

  // Watching: when the user starts typing in a long form, offer to record
  // the site. Asked once per page.
  const LONG_FORM = 6; // visible fields in the form, or the page if formless
  let suggested = false;

  function maybeSuggest(e) {
    if (mode !== 'watch' || suggested || !e.isTrusted || !(e.target instanceof Element)) return;
    const box = e.target.closest('form') || document.body;
    let n = 0;
    for (const f of collect().values()) if (box.contains(f.els[0]) && visible(f.els[0])) n++;
    if (n < LONG_FORM) return;
    suggested = true;
    ui.show(`This page has a long form. Save what you type on ${location.host}?`, [
      {
        label: 'Record this site',
        on: async () => {
          await FS.setSite(location.origin, true);
          startRecording();
        },
      },
      { label: 'Not now', on: ui.hide },
      {
        label: 'Never on this site',
        on: async () => {
          await FS.setNever(location.origin, true);
          teardown();
        },
      },
    ]);
  }

  // From watching to recording: the timeline so far is saved at once.
  function startRecording() {
    if (mode === 'record' || stopped) return;
    mode = 'record';
    announce();
    saveNow();
    // A pause set while the site was enabled before still holds.
    const text = paused
      ? 'This site is paused: nothing is saved until you resume it from the popup.'
      : 'Recording this site. What you typed so far is saved.';
    const shown = ui.show(text, [{ label: 'Close', on: ui.hide }]);
    setTimeout(() => ui.hide(shown), 4000); // unless something else is shown by then (a restore)
  }

  // ---------------------------------------------------------------- restore

  // The recorded timeline, with each run of field changes between two clicks
  // reduced to the last value of each field.
  function plan(events) {
    const out = [];
    let run = new Map();
    const flush = () => {
      for (const [k, v] of run) out.push({ t: 'set', k, v });
      run = new Map();
    };
    for (const e of events) {
      if (e.t === 'set') {
        run.delete(e.k);
        run.set(e.k, e.v);
      } else {
        flush();
        out.push(e);
      }
    }
    flush();
    return out;
  }

  async function waitFor(fn, ms, run) {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (run?.stop || Date.now() > end) return null;
      await sleep(150);
    }
  }

  // Wait until no request is in flight and the DOM has stopped changing.
  function settle(run, quiet = 300, max = 6000) {
    return new Promise((resolve) => {
      const start = Date.now();
      let last = start;
      const mo = new MutationObserver(() => (last = Date.now()));
      mo.observe(document.body || root, { childList: true, subtree: true, characterData: true });
      const iv = setInterval(() => {
        const now = Date.now();
        if (run?.stop || now - start > max || (reqPending() === 0 && now - last >= quiet)) {
          clearInterval(iv);
          mo.disconnect();
          resolve();
        }
      }, 50);
    });
  }

  function setNative(el, value) {
    const proto =
      el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
  }

  function fire(el, ...types) {
    for (const type of types) {
      const ev = type === 'keyup' ? new KeyboardEvent(type, { bubbles: true }) : new Event(type, { bubbles: true });
      el.dispatchEvent(ev);
    }
  }

  // Leave a field as a person would, with Tab: date pickers and similar
  // popups that open on focus close on it (bootstrap and jQuery UI pickers,
  // daterangepicker), where a blur alone leaves them open. A script-made
  // Tab moves no focus and types nothing. The hook sends it from the page's
  // own world, where its key code can be read.
  function leave(el) {
    if (hookHere()) el.dispatchEvent(new CustomEvent('formstash:tab', { bubbles: true }));
    else for (const type of ['keydown', 'keyup']) el.dispatchEvent(new KeyboardEvent(type, { key: 'Tab', code: 'Tab', bubbles: true }));
    el.blur();
  }

  // Each kind of field is filled by the gentlest method first; after the page
  // settles the value is read back, and a stronger method is tried if it did
  // not stick. Returns whether the field ends up holding the saved value.
  const apply = {
    async text(f, v, run) {
      const el = f.els[0];
      const ok = () => norm(el.value) === norm(v.v);
      if (ok()) return true;

      // 1. Edit as a person would: trusted input events, undo history, masks.
      if (visible(el) && (el.tagName === 'TEXTAREA' || TEXT_TYPES.has(el.type))) {
        el.focus();
        try {
          el.select();
        } catch {}
        if (document.activeElement === el) {
          document.execCommand(v.v === '' ? 'delete' : 'insertText', false, v.v);
          fire(el, 'keyup', 'change');
          leave(el);
          await settle(run);
          if (ok()) return true;
        }
      }
      // 2. Set the value and announce it to whatever listens.
      el.focus();
      setNative(el, v.v);
      fire(el, 'input', 'keyup', 'change');
      leave(el);
      await settle(run);
      return ok();
    },

    async 'select-one'(f, v, run) {
      const el = f.els[0];
      let opt = await waitFor(() => [...el.options].find((o) => o.value === v.v), 6000, run);
      if (!opt && v.x) opt = [...el.options].find((o) => norm(o.text) === v.x);
      if (!opt) return false;
      if (el.value !== opt.value) {
        setNative(el, opt.value);
        fire(el, 'input', 'change');
        await settle(run);
      }
      return el.value === opt.value;
    },

    async 'select-multiple'(f, v, run) {
      const el = f.els[0];
      for (const o of el.options) o.selected = v.m.includes(o.value);
      fire(el, 'input', 'change');
      await settle(run);
      return true;
    },

    async checkbox(f, v, run) {
      const el = f.els[0];
      if (el.checked === v.c) return true;
      el.click(); // runs the page's click handlers, like a real click
      await settle(run);
      if (el.checked !== v.c) {
        el.checked = v.c;
        fire(el, 'input', 'change');
      }
      return el.checked === v.c;
    },

    async radio(f, v, run) {
      if (v.v == null) return true;
      const el = f.els.find((r) => r.value === v.v);
      if (!el) return false;
      if (!el.checked) {
        el.click();
        await settle(run);
        if (!el.checked) {
          el.checked = true;
          fire(el, 'input', 'change');
        }
      }
      return el.checked;
    },

    async rich(f, v, run) {
      const el = f.els[0];
      const ok = () => norm(el.innerText) === v.x;
      if (ok()) return true;
      const selectAll = () => {
        el.focus();
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      };

      // 1. Paste: every rich text editor handles it, from the event's data.
      selectAll();
      const dt = new DataTransfer();
      dt.setData('text/html', v.h);
      dt.setData('text/plain', v.x);
      const handled = !el.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
      );
      // 2. Nobody handled the paste: let the browser insert it as an edit.
      if (!handled) document.execCommand('insertHTML', false, v.h);
      await settle(run);
      if (ok()) return true;

      // 3. Replace the markup outright.
      el.innerHTML = v.h;
      fire(el, 'input', 'change');
      await settle(run);
      return ok();
    },

    async file(f, v, run) {
      if (v.tooLarge) return false; // named in the final message
      const el = f.els[0];
      const dt = new DataTransfer();
      for (const s of v.files || []) {
        const data = await FS.fileData(s);
        if (!data) return false;
        const blob = await (await fetch(data)).blob();
        dt.items.add(new File([blob], s.name, { type: s.type, lastModified: s.lastModified }));
      }
      el.files = dt.files;
      fire(el, 'input', 'change');
      await settle(run);
      return el.files.length === dt.files.length;
    },
  };

  // A saved value fits a field only if it is of the field's kind (a page may
  // have changed a field since). One field failing does not end the restore.
  const FITS = {
    text: (v) => typeof v.v === 'string',
    'select-one': (v) => typeof v.v === 'string',
    'select-multiple': (v) => Array.isArray(v.m),
    checkbox: (v) => typeof v.c === 'boolean',
    radio: (v) => 'v' in v,
    rich: (v) => typeof v.h === 'string',
    file: (v) => Array.isArray(v.files),
  };
  async function fill(f, v, run) {
    if (!FITS[f.kind]?.(v)) return false;
    try {
      return await apply[f.kind](f, v, run);
    } catch (err) {
      console.warn('formstash: could not fill a field', err);
      return false;
    }
  }

  function resolveClick(d) {
    if (d.id) {
      const el = document.getElementById(d.id);
      if (el) return el;
    }
    let el = null;
    try {
      el = document.querySelector(d.path);
    } catch {}
    if (el && label(el) === d.text) return el;
    if (d.text) {
      const same = [...document.querySelectorAll(d.tag)].filter((x) => label(x) === d.text);
      return same.find(visible) || same[0] || el;
    }
    return el;
  }

  // A recorded click that sent the user's data: the user decides.
  function pause(step, el, run) {
    return new Promise((resolve) => {
      const name = step.d.text || step.d.id || 'a button';
      const prevOutline = el?.style.outline;
      let done = false;
      const finish = (go) => {
        if (done) return;
        done = true;
        document.removeEventListener('click', onUserClick, true);
        if (el) el.style.outline = prevOutline;
        resolve(go);
      };
      const onUserClick = (e) => {
        if (e.isTrusted && el && el.contains(e.target)) finish(true);
      };
      run.cancel = () => finish(false);
      document.addEventListener('click', onUserClick, true);
      if (el) {
        el.style.outline = '3px solid #f59e0b';
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      const msg = el
        ? `Next you clicked “${name}”, which sent your data to the site. Check the form, then click it to go on.`
        : `Next you clicked “${name}”, which sent your data to the site, but it isn't on the page now. Do that step yourself, then continue.`;
      ui.show(msg, [
        el && {
          label: 'Click it for me',
          on: () => {
            finish(true);
            el.click();
          },
        },
        { label: 'Continue', on: () => finish(true) },
        {
          label: 'Stop',
          on: () => {
            run.stop = true;
            finish(false);
          },
        },
      ]);
    });
  }

  let running = null;

  // Set before anything is awaited, so a double click restores once.
  async function restore(id, anyPage = false) {
    if (running) return;
    const run = (running = { stop: false, cancel: null });
    try {
      await replay(id, anyPage, run);
    } finally {
      running = null;
    }
  }

  async function replay(id, anyPage, run) {
    const close = [{ label: 'Close', on: ui.hide }];
    // This page's own session: replaying it would change it, and its values
    // are already here.
    if (id === session.id) return ui.show('That is the session this page is recording now.', close);
    const src = await FS.get(id);
    if (!src) return ui.show('That session is gone.', close);
    if (src.origin !== location.origin) return ui.show(`That session was saved on ${src.origin}, not on this site.`, close);
    if (!anyPage && src.path !== location.pathname) {
      return ui.show(`That session was saved on ${src.path}, and this page is ${location.pathname}. Restore it here anyway?`, [
        { label: 'Restore here', on: () => restore(id, true) },
        { label: 'Cancel', on: ui.hide },
      ]);
    }

    const steps = plan(src.events);
    const missed = [];
    const filled = new Set();
    const stopBtn = { label: 'Stop', on: () => (run.stop = true) };

    try {
      for (const [i, step] of steps.entries()) {
        if (run.stop) break;
        ui.show(`Restoring… step ${i + 1} of ${steps.length}`, [stopBtn]);
        if (step.t === 'set') {
          const f = await waitFor(() => collect().get(step.k), 6000, run);
          if (f && (await fill(f, step.v, run))) filled.add(step.k);
          else missed.push(step.k);
        } else {
          const el = await waitFor(() => {
            const x = resolveClick(step.d);
            return visible(x) ? x : null;
          }, step.sends ? 1500 : 6000, run);
          if (step.sends) {
            if (!(await pause(step, el, run))) break;
          } else if (el) {
            el.click();
          } else {
            missed.push('click: ' + (step.d.text || step.d.id || step.d.path));
            continue;
          }
          await settle(run, 500);
        }
      }

      // Anything the timeline left different from the final values.
      if (!run.stop) {
        for (const [k, v] of Object.entries(src.values)) {
          const f = collect().get(k);
          if (!f || f.kind === 'file' || JSON.stringify(read(f)) === JSON.stringify(v)) continue;
          if (await fill(f, v, run)) filled.add(k);
        }
      }
    } catch (err) {
      console.error('formstash: restore failed', err);
      missed.push('error: ' + err.message);
    }
    if (stopped) return; // cut off midway: the extension restarted

    const really = [...new Set(missed)].filter((k) => {
      const f = collect().get(k);
      return !f || JSON.stringify(read(f)) !== JSON.stringify(src.values[k]);
    });
    if (really.length) console.info('formstash: not restored', really);
    // Named as the page labels them; clicks as their button reads.
    const names = really.map((k) => (k.startsWith('click: ') ? k : src.labels?.[k] || k.replace(/^\w+:/, '')));
    const head = run.stop ? 'Restore stopped.' : 'Restore finished.';
    const tail = really.length ? ` Not restored: ${names.map((n) => `“${n}”`).join(', ')}.` : '';
    const count = filled.size === 1 ? '1 field filled.' : `${filled.size} fields filled.`;
    ui.show(`${head} ${count}${tail}`, close);
  }

  // ---------------------------------------------------------------- banner

  const ui = (() => {
    let host;
    let msg;
    let extra;
    let btns;
    let pressedAt = 0;
    let shown = 0; // counts the messages shown
    // The buttons work only once Chrome reports the banner fully visible
    // (not covered, faded or distorted by the page) for a moment: a page
    // cannot hide it under a click meant for something else. Where Chrome
    // cannot tell, they work as soon as shown.
    const CAN_TELL = 'isVisible' in IntersectionObserverEntry.prototype;
    let ready = !CAN_TELL;
    let readyTimer;
    let watcher;
    const setReady = (on) => {
      ready = on;
      btns?.querySelectorAll('button').forEach((b) => (b.disabled = !on));
    };
    function ensure() {
      if (host?.isConnected) return;
      watcher?.disconnect();
      host = document.createElement('formstash-ui');
      // Closed, and only real clicks count: the page's scripts can neither
      // read the banner (session names) nor press its buttons.
      const shadow = host.attachShadow({ mode: 'closed' });
      shadow.innerHTML = `
        <style>
          .box { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; max-width: 360px;
            font: 13px/1.4 system-ui, sans-serif; color: #f8fafc; background: #1e293b;
            border-radius: 10px; padding: 12px 14px; box-shadow: 0 8px 24px rgb(0 0 0 / .3); }
          b { color: #fbbf24; }
          .btns { display: flex; gap: 6px; margin-top: 10px; flex-wrap: wrap; }
          button { font: inherit; border: 0; border-radius: 6px; padding: 4px 10px; cursor: pointer;
            background: #334155; color: inherit; }
          button:first-child { background: #f59e0b; color: #1e293b; }
          button:disabled { opacity: .6; cursor: default; }
          select { font: inherit; width: 100%; margin-top: 8px; padding: 4px 6px; border-radius: 6px;
            border: 1px solid #475569; background: #0f172a; color: inherit; }
        </style>
        <div class="box" role="status"><b>formstash</b> <span class="msg"></span><div class="extra"></div><div class="btns"></div></div>`;
      msg = shadow.querySelector('.msg');
      extra = shadow.querySelector('.extra');
      btns = shadow.querySelector('.btns');
      root.appendChild(host); // outside <body>, so settle() does not see it change
      if (CAN_TELL) {
        ready = false;
        watcher = new IntersectionObserver(
          ([e]) => {
            clearTimeout(readyTimer);
            if (e.isVisible) readyTimer = setTimeout(() => setReady(true), 400);
            else setReady(false);
          },
          { trackVisibility: true, delay: 100 },
        );
        watcher.observe(shadow.querySelector('.box'));
      }
    }
    return {
      // `more`: an optional element shown between the message and the buttons.
      show(text, buttons = [], more = null) {
        ensure();
        msg.textContent = text;
        extra.replaceChildren(...(more ? [more] : []));
        btns.replaceChildren(
          ...buttons.filter(Boolean).map(({ label, on }) => {
            const b = document.createElement('button');
            b.textContent = label;
            b.disabled = !ready;
            // The second click of a double click was meant for the button
            // pressed first (on Restore, it would otherwise land on Stop).
            b.addEventListener('click', (e) => {
              if (!e.isTrusted || !ready || Date.now() - pressedAt < 500) return;
              pressedAt = Date.now();
              on();
            });
            return b;
          }),
        );
        return ++shown;
      },
      // `only`: hide just that message (what `show` returned), if still up.
      hide(only) {
        if (typeof only === 'number' && only !== shown) return;
        watcher?.disconnect();
        clearTimeout(readyTimer);
        host?.remove();
      },
    };
  })();

  // Offer the sessions saved for this page, e.g. after a reload: the newest
  // preselected, any other one a pick away, bookmarks listed first.
  async function offer() {
    await pauseRead;
    if (mode !== 'record') return;
    const saved = (await FS.list(location.origin)).filter(
      (s) => s.path === location.pathname && s.id !== session.id && FS.fieldCount(s),
    );
    if (!saved.length || running) return;
    // Same path, maybe another query (/edit?id=1, /edit?id=2): those show
    // their query, and one with this page's query is preselected.
    const query = (s) => {
      try {
        return new URL(s.url).search;
      } catch {
        return location.search;
      }
    };
    const first = saved.find((s) => query(s) === location.search) || saved[0];
    const describe = (s) => {
      const what = `${FS.time(s.updated)} · ${FS.fieldCount(s)} fields`;
      const name = s.meta.starred ? '★ ' + (s.meta.name || what) : what;
      return name + (s.meta.locked ? ' 🔒' : '') + (query(s) === location.search ? '' : ' · ' + query(s));
    };

    let pick = null;
    if (saved.length > 1) {
      pick = document.createElement('select');
      pick.setAttribute('aria-label', 'Session to restore');
      const group = (label, list) => {
        if (!list.length) return;
        const g = document.createElement('optgroup');
        g.label = label;
        for (const s of list) g.append(new Option(describe(s), s.id, false, s.id === first.id));
        pick.append(g);
      };
      group('Bookmarked', saved.filter((s) => s.meta.starred));
      group('Recent', saved.filter((s) => !s.meta.starred));
    }
    const text =
      saved.length > 1
        ? `Restore a form you filled on this page? ${saved.length} are saved.`
        : `Restore the form you filled at ${FS.time(first.updated)} (${FS.fieldCount(first)} fields)${query(first) === location.search ? '' : ' on ' + query(first)}?`;
    ui.show(
      text,
      [
        { label: 'Restore', on: () => restore(pick ? pick.value : first.id) },
        { label: 'Dismiss', on: ui.hide },
      ],
      pick,
    );
  }

  // Whether a Chrome match pattern (`https://*.example.com/*`,
  // `<all_urls>`) covers a URL.
  function covers(pattern, href) {
    const url = new URL(href);
    if (pattern === '<all_urls>') return /^(https?|file|ftp):$/.test(url.protocol);
    const m = /^(\*|[a-z]+):\/\/([^/]*)(\/.*)$/.exec(pattern);
    if (!m) return false;
    const [, scheme, host, path] = m;
    if (scheme === '*' ? !/^https?:$/.test(url.protocol) : url.protocol !== scheme + ':') return false;
    const [hostname, port] = host.split(':');
    if (port && port !== '*' && port !== url.port) return false;
    if (hostname !== '*') {
      const base = hostname.replace(/^\*\./, '');
      const ok = hostname.startsWith('*.') ? url.hostname === base || url.hostname.endsWith('.' + base) : url.hostname === hostname;
      if (!ok) return false;
    }
    const glob = new RegExp('^' + path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    return glob.test(url.pathname + url.search);
  }

  function onMessage(msg, _sender, reply) {
    if (msg?.fs === 'ping') reply({ ok: true, paused, mode });
    if (msg?.fs === 'site-on') startRecording();
    if (msg?.fs === 'site-off' || (msg?.fs === 'suggest-off' && mode === 'watch')) {
      saveNow(); // keep what was recorded so far (nothing, if only watching)
      teardown();
      reply({ stopped: true });
    }
    if (msg?.fs === 'current') reply({ id: session.id });
    // Access was removed: stop unless something still granted covers us.
    if (msg?.fs === 'disabled' && !(msg.remaining || []).some((p) => covers(p, location.href))) {
      saveNow(); // keep what was typed so far, record nothing more
      teardown();
      reply({ stopped: true });
    }
    if (msg?.fs === 'restore') {
      restore(msg.id);
      reply({ ok: true });
    }
  }
  chrome.runtime.onMessage.addListener(onMessage);

  scan();
  setTimeout(offer, 600);
  pauseRead.then(announce);
})();
