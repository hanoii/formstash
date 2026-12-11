// Runs in the page's own JavaScript world (MAIN) at document_start.
// Watches XHR and fetch so the content script can tell when the page has gone
// quiet (no request in flight) and whether a click sent the user's data.
// Counts are published as data attributes on <html>; each request is also
// announced with a `formstash:request` event whose detail is a JSON string
// of its method, URL and body text. Nothing leaves the page.
(() => {
  if (window.__formstashHook) return;
  window.__formstashHook = true;

  const root = document.documentElement;
  let pending = 0;
  let total = 0;
  const publish = () => {
    root.dataset.fsPending = String(pending);
    root.dataset.fsTotal = String(total);
  };

  function bodyText(body) {
    if (body == null) return '';
    if (typeof body === 'string') return body;
    if (body instanceof URLSearchParams) return body.toString();
    if (body instanceof FormData) {
      return [...body].map(([k, v]) => `${k}=${typeof v === 'string' ? v : v.name}`).join('&');
    }
    return '[binary]'; // Blob, ArrayBuffer, stream: unknown, treated as data
  }

  // Each request is announced at its start (`formstash:request`: id, method,
  // URL, body text) and at its end (`formstash:done`: id).
  let nextId = 0;
  function start(method, url, body) {
    pending++;
    total++;
    publish();
    let b = '';
    try {
      b = bodyText(body);
    } catch {}
    const i = ++nextId;
    document.dispatchEvent(
      new CustomEvent('formstash:request', {
        detail: JSON.stringify({ i, m: String(method || 'GET').toUpperCase(), u: String(url), b: b.slice(0, 500000) }),
      }),
    );
    return i;
  }
  const end = (i) => {
    pending = Math.max(0, pending - 1);
    publish();
    document.dispatchEvent(new CustomEvent('formstash:done', { detail: String(i) }));
  };
  const once = (i) => {
    let done = false;
    return () => {
      if (!done) end(i);
      done = true;
    };
  };

  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__fs = { method, url };
    return open.call(this, method, url, ...rest);
  };
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (body) {
    const done = once(start(this.__fs?.method, this.__fs?.url, body));
    this.addEventListener('loadend', done, { once: true });
    try {
      return send.call(this, body);
    } catch (err) {
      done();
      throw err;
    }
  };

  const fetch = window.fetch;
  window.fetch = function (input, init) {
    const req = input instanceof Request ? input : null;
    const reqBody = req && !/^(GET|HEAD)$/i.test(req.method) ? '[binary]' : null; // a Request's body can't be read synchronously
    const done = once(start(init?.method || req?.method, req ? req.url : input, init?.body ?? reqBody));
    try {
      return fetch.call(this, input, init).finally(done);
    } catch (err) {
      done();
      throw err;
    }
  };

  // Other ways a page sends data: beacons, WebSocket messages, and a form
  // submitted from script (no submit event), say into an iframe or new tab.
  const beacon = navigator.sendBeacon;
  if (beacon) {
    navigator.sendBeacon = function (url, data) {
      end(start('POST', url, data));
      return beacon.apply(this, arguments);
    };
  }
  const wsSend = window.WebSocket?.prototype.send;
  if (wsSend) {
    WebSocket.prototype.send = function (data) {
      end(start('WS', this.url, data));
      return wsSend.apply(this, arguments);
    };
  }
  const formSubmit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function () {
    end(start(this.method || 'GET', this.action, '[form]'));
    return formSubmit.apply(this, arguments);
  };

  // A Tab on a field, asked for by the content script with a `formstash:tab`
  // event. Built here because the key code it carries must be visible to the
  // page's scripts (jQuery plugins read keyCode), and one set from the
  // content script's world is not.
  document.addEventListener(
    'formstash:tab',
    (e) => {
      for (const type of ['keydown', 'keyup']) {
        const ev = new KeyboardEvent(type, { key: 'Tab', code: 'Tab', bubbles: true, cancelable: true });
        for (const prop of ['keyCode', 'which']) Object.defineProperty(ev, prop, { get: () => 9 });
        e.target.dispatchEvent(ev);
      }
    },
    true,
  );

  // Added to a page that had already started (an open tab, when a site is
  // enabled or the extension restarts): the page may hold its own copy of
  // fetch from before, which this does not see. Clicks are then unknown.
  root.dataset.fsHook = document.readyState === 'loading' ? '1' : 'late';
  publish();
})();
