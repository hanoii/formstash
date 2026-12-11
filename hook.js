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

  function start(method, url, body) {
    pending++;
    total++;
    publish();
    let b = '';
    try {
      b = bodyText(body);
    } catch {}
    document.dispatchEvent(
      new CustomEvent('formstash:request', {
        detail: JSON.stringify({ m: String(method || 'GET').toUpperCase(), u: String(url), b: b.slice(0, 500000) }),
      }),
    );
  }
  const end = () => {
    pending = Math.max(0, pending - 1);
    publish();
  };

  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__fs = { method, url };
    return open.call(this, method, url, ...rest);
  };
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (body) {
    start(this.__fs?.method, this.__fs?.url, body);
    this.addEventListener('loadend', end, { once: true });
    try {
      return send.call(this, body);
    } catch (err) {
      end();
      throw err;
    }
  };

  const fetch = window.fetch;
  window.fetch = function (input, init) {
    const req = input instanceof Request ? input : null;
    const reqBody = req && !/^(GET|HEAD)$/i.test(req.method) ? '[binary]' : null; // a Request's body can't be read synchronously
    start(init?.method || req?.method, req ? req.url : input, init?.body ?? reqBody);
    return fetch.call(this, input, init).finally(end);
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

  root.dataset.fsHook = '1';
  publish();
})();
