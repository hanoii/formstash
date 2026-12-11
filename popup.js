const $ = (s) => document.querySelector(s);
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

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

function button(label, on, primary) {
  const b = document.createElement('button');
  b.textContent = label;
  if (primary) b.className = 'primary';
  b.addEventListener('click', on);
  return b;
}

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
  toggle.onclick = async () => {
    if (enabled) await chrome.permissions.remove({ origins: [pattern] });
    else await chrome.permissions.request({ origins: [pattern] });
    render();
  };

  const sessions = await FS.list(origin);
  const list = $('#list');
  list.replaceChildren();
  for (const s of sessions) {
    const li = document.createElement('li');
    const steps = s.events.filter((e) => e.t === 'click').length;
    li.innerHTML = '<div class="when"></div><div class="meta"></div><div class="actions"></div>';
    li.querySelector('.when').textContent = `${FS.time(s.updated)} · ${FS.fieldCount(s)} fields, ${steps} clicks`;
    li.querySelector('.meta').textContent = s.path + (s.title ? ' · ' + s.title : '');
    li.querySelector('.meta').title = s.url;
    const actions = [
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
          true,
        ),
      button('Copy JSON', async () => {
        await navigator.clipboard.writeText(JSON.stringify(s, null, 2));
        note('Copied.');
      }),
      button('Delete', async () => {
        await FS.remove(s.id);
        render();
      }),
    ];
    li.querySelector('.actions').append(...actions.filter(Boolean));
    list.append(li);
  }

  if (!enabled) note('Not recording here. Enable to start saving forms on this site.');
  else if (!sessions.length) note('Nothing saved yet. Fill a form and it is saved as you type.');
  else note('');
}

render();
