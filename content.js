// formstash content script: records what you do in a page's forms and
// replays it on request. Runs only on origins the user enabled.
(() => {
  if (window.__formstash) return;
  window.__formstash = true;

  // ---------------------------------------------------------------- basics

  const root = document.documentElement;
  const hookOn = () => root.dataset.fsHook === '1';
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
  const SENSITIVE = /cvv|cvc|csc|card.?num|cc.?num|card.?exp|cc.?exp/i;
  const TEXT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'number', '']);
  const MAX_FILE_BYTES = 10 * 1024 * 1024;

  function eligible(el) {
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
        const key = 'radio:' + el.name;
        const group = fields.get(key) || { kind, els: [] };
        group.els.push(el);
        fields.set(key, group);
      } else {
        fields.set(keyFor(el), { kind, els: [el] });
      }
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
    for (const [k, f] of collect()) {
      if (f.kind === 'file') continue; // recorded by onFileChange
      const v = read(f);
      const json = JSON.stringify(v);
      const prev = seen.get(k);
      if (prev === json) continue;
      seen.set(k, json);
      if (prev === undefined && isDefault(f)) continue; // first sight, untouched
      recordSet(k, v, f.els[0]);
    }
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
      console.info('formstash: files too large to keep', el);
      return;
    }
    const stored = await Promise.all(
      files.map(
        (f) =>
          new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve({ name: f.name, type: f.type, lastModified: f.lastModified, data: r.result });
            r.onerror = () => reject(r.error);
            r.readAsDataURL(f);
          }),
      ),
    );
    recordSet(entry[0], { files: stored }, el);
  }

  // Clicks on buttons and links are recorded too, because they are what
  // builds dynamic parts of a form (add a row, next step). A click is marked
  // `sends` when, within a moment and before the next click, it submitted a
  // form, left the page, or started a request carrying what the user typed.
  // Restore never replays those on its own. Requests that carry none of it
  // (loading a list of countries, even by POST) do not count.
  const CLICKABLE =
    'button, a[href], input[type=button], input[type=submit], input[type=image], [role=button]';
  const CLICK_WINDOW = 1500;
  let lastClick = null; // { ev, at }

  const inWindow = () => lastClick && Date.now() - lastClick.at <= CLICK_WINDOW;
  const markSends = (why) => {
    if (!inWindow() || lastClick.ev.sends) return;
    lastClick.ev.sends = why;
    touch();
  };

  // What the user has typed, to recognize it inside a request: saved values
  // plus whatever the page holds right now, card and password fields
  // included (compared in memory only, never stored). Three characters or more.
  const NOT_TYPED = '[type=hidden], [type=checkbox], [type=radio], [type=button], [type=submit], [type=reset], [type=image], [type=file]';
  function typedValues() {
    const out = new Set();
    for (const v of Object.values(session.values)) {
      if (typeof v.v === 'string') out.add(v.v.trim());
      if (v.h !== undefined) out.add(v.x);
    }
    for (const el of document.querySelectorAll('input, textarea')) {
      if (!el.matches(NOT_TYPED) && el.value) out.add(el.value.trim());
    }
    return [...out].filter((v) => v.length >= 3);
  }

  // Buttons that read like the last step of a form always pause on restore,
  // even when no request was seen (say validation stopped them last time).
  const FINAL_ACTION =
    /\b(pay|pag(ar|ue|o)|submit|send|enviar|confirm|conclu|finaliz|finish|checkout|buy|compra|order|pedido|save|salvar|guardar|reserv|book|place)/i;

  function carriesTypedData({ u, b }) {
    if (b === '[binary]') return true;
    if (!b && !u.includes('?')) return false;
    let hay = b + ' ' + u;
    try {
      hay += ' ' + decodeURIComponent(hay.replace(/\+/g, ' '));
    } catch {}
    return typedValues().some((v) => hay.includes(v) || hay.includes(encodeURIComponent(v)));
  }

  function onRequest(e) {
    if (!inWindow() || lastClick.ev.sends) return;
    let req;
    try {
      req = JSON.parse(e.detail);
    } catch {
      return;
    }
    scan(); // make sure the latest typing is in session.values
    lastClick.ev.reqs = (lastClick.ev.reqs || 0) + 1;
    if (carriesTypedData(req)) markSends(`${req.m} ${req.u}`);
  }

  function onClick(e) {
    const el = e.target instanceof Element ? e.target.closest(CLICKABLE) : null;
    if (!el) return; // clicks inside our own banner are retargeted to its host
    scan(); // values first, so the timeline keeps their order
    const ev = {
      t: 'click',
      d: { id: el.id && idUnique(el.id) ? el.id : '', path: cssPath(el), text: label(el), tag: el.tagName.toLowerCase() },
      sends: false,
    };
    if (FINAL_ACTION.test(ev.d.text)) ev.sends = 'looks like a final action';
    else if (!hookOn()) ev.sends = 'unknown: request hook missing'; // assume the worst
    session.events.push(ev);
    lastClick = { ev, at: Date.now() };
    touch();
  }

  let saveTimer;
  let pruned = false;
  let stopped = false;

  // Paused from the popup: keep following the page, save nothing. Resuming
  // saves this page's session as it is by then.
  const pausedKey = 'fs:p:' + location.origin;
  let paused = true; // until the stored value is read
  const pauseRead = FS.isPaused(location.origin).then(
    (p) => (paused = p),
    () => (paused = false),
  );
  const announce = () => chrome.runtime.sendMessage({ fs: 'active', paused }).catch(() => {}); // the icon's badge
  function onStorage(changes, area) {
    if (area !== 'local' || !(pausedKey in changes)) return;
    paused = Boolean(changes[pausedKey].newValue);
    announce();
    if (!paused) scheduleSave();
  }
  chrome.storage.onChanged.addListener(onStorage);
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 400);
  }
  async function saveNow() {
    clearTimeout(saveTimer);
    if (stopped) return;
    if (!alive()) return teardown();
    await pauseRead;
    if (paused) return;
    if (!session.events.some((e) => e.t === 'set')) return; // nothing typed yet
    try {
      // Locked from the popup while still recording: leave it as it is and
      // go on in a copy.
      if ((await FS.getMeta(session.id)).locked) {
        session.copyOf = session.id;
        session.id = crypto.randomUUID();
      }
      await FS.save(session);
      if (!pruned) {
        pruned = true;
        await FS.prune(session.origin);
      }
    } catch (err) {
      console.warn('formstash: save failed', err);
    }
  }

  const listeners = [
    ['input', scanSoon],
    ['change', scanSoon],
    ['change', onFileChange],
    ['keyup', scanSoon],
    ['focusout', scanSoon],
    ['click', onClick],
    ['submit', () => markSends('form submit')],
    ['formstash:request', onRequest],
  ];
  for (const [type, fn] of listeners) document.addEventListener(type, fn, true);
  const pagehide = () => {
    scan();
    markSends('left the page'); // a click just before leaving the page navigated
    saveNow();
  };
  addEventListener('pagehide', pagehide);
  const interval = setInterval(scan, 1000);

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
    for (const [type, fn] of listeners) document.removeEventListener(type, fn, true);
    removeEventListener('pagehide', pagehide);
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
    if (hookOn()) el.dispatchEvent(new CustomEvent('formstash:tab', { bubbles: true }));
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
      const el = f.els[0];
      const dt = new DataTransfer();
      for (const s of v.files || []) {
        const blob = await (await fetch(s.data)).blob();
        dt.items.add(new File([blob], s.name, { type: s.type, lastModified: s.lastModified }));
      }
      el.files = dt.files;
      fire(el, 'input', 'change');
      await settle(run);
      return el.files.length === dt.files.length;
    },
  };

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

  async function restore(id) {
    if (running) return;
    const src = await FS.get(id);
    if (!src) return ui.show('That session is gone.', [{ label: 'Close', on: ui.hide }]);

    const run = (running = { stop: false });
    const steps = plan(src.events);
    const missed = [];
    const stopBtn = { label: 'Stop', on: () => (run.stop = true) };
    let filled = 0;

    try {
      for (const [i, step] of steps.entries()) {
        if (run.stop) break;
        ui.show(`Restoring… step ${i + 1} of ${steps.length}`, [stopBtn]);
        if (step.t === 'set') {
          const f = await waitFor(() => collect().get(step.k), 6000, run);
          if (f && (await apply[f.kind](f, step.v, run))) filled++;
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
          await apply[f.kind](f, v, run);
        }
      }
    } catch (err) {
      console.error('formstash: restore failed', err);
      missed.push('error: ' + err.message);
    } finally {
      running = null;
    }

    const really = [...new Set(missed)].filter((k) => {
      const f = collect().get(k);
      return !f || JSON.stringify(read(f)) !== JSON.stringify(src.values[k]);
    });
    if (really.length) console.info('formstash: not restored', really);
    // Named as the page labels them; clicks as their button reads.
    const names = really.map((k) => (k.startsWith('click: ') ? k : src.labels?.[k] || k.replace(/^\w+:/, '')));
    const head = run.stop ? 'Restore stopped.' : 'Restore finished.';
    const tail = really.length ? ` Not restored: ${names.map((n) => `“${n}”`).join(', ')}.` : '';
    ui.show(`${head} ${filled} fields filled.${tail}`, [{ label: 'Close', on: ui.hide }]);
  }

  // ---------------------------------------------------------------- banner

  const ui = (() => {
    let host;
    let msg;
    let extra;
    let btns;
    function ensure() {
      if (host?.isConnected) return;
      host = document.createElement('formstash-ui');
      const shadow = host.attachShadow({ mode: 'open' });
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
          select { font: inherit; width: 100%; margin-top: 8px; padding: 4px 6px; border-radius: 6px;
            border: 1px solid #475569; background: #0f172a; color: inherit; }
        </style>
        <div class="box" role="status"><b>formstash</b> <span class="msg"></span><div class="extra"></div><div class="btns"></div></div>`;
      msg = shadow.querySelector('.msg');
      extra = shadow.querySelector('.extra');
      btns = shadow.querySelector('.btns');
      root.appendChild(host); // outside <body>, so settle() does not see it change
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
            b.addEventListener('click', on);
            return b;
          }),
        );
      },
      hide() {
        host?.remove();
      },
    };
  })();

  // Offer the sessions saved for this page, e.g. after a reload: the newest
  // preselected, any other one a pick away, bookmarks listed first.
  async function offer() {
    const saved = (await FS.list(location.origin)).filter(
      (s) => s.path === location.pathname && s.id !== session.id && FS.fieldCount(s),
    );
    if (!saved.length || running) return;
    const describe = (s) => {
      const what = `${FS.time(s.updated)} · ${FS.fieldCount(s)} fields`;
      const name = s.meta.starred ? '★ ' + (s.meta.name || what) : what;
      return name + (s.meta.locked ? ' 🔒' : '');
    };

    let pick = null;
    if (saved.length > 1) {
      pick = document.createElement('select');
      pick.setAttribute('aria-label', 'Session to restore');
      const group = (label, list) => {
        if (!list.length) return;
        const g = document.createElement('optgroup');
        g.label = label;
        for (const s of list) g.append(new Option(describe(s), s.id, false, s.id === saved[0].id));
        pick.append(g);
      };
      group('Bookmarked', saved.filter((s) => s.meta.starred));
      group('Recent', saved.filter((s) => !s.meta.starred));
    }
    const text =
      saved.length > 1
        ? `Restore a form you filled on this page? ${saved.length} are saved.`
        : `Restore the form you filled at ${FS.time(saved[0].updated)} (${FS.fieldCount(saved[0])} fields)?`;
    ui.show(
      text,
      [
        { label: 'Restore', on: () => restore(pick ? pick.value : saved[0].id) },
        { label: 'Dismiss', on: ui.hide },
      ],
      pick,
    );
  }

  function onMessage(msg, _sender, reply) {
    if (msg?.fs === 'ping') reply({ ok: true, paused });
    if (msg?.fs === 'current') reply({ id: session.id });
    if (msg?.fs === 'disabled' && msg.origins?.includes(location.origin + '/*')) {
      saveNow().finally(teardown); // keep what was typed so far, record nothing more
      ui.hide();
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
