# formstash

A Chrome extension that saves what you type into web forms and restores it, after a reload, a crash or a submit that failed. It works on any form without site-specific code, and it runs only on the sites you enable.

## Install

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. On a site with a form, open the formstash popup and click **Enable on this site**.

After editing the code, click the reload icon on the extension's card, then reload the page. Popup changes show the next time the popup opens.

## Use

Fill the form as usual. Every page load is a session, saved as you type. The toolbar icon, a form, carries the state of each tab as a badge: a red record dot where formstash is recording, an amber pause where the site is paused, and a hollow gray circle (on a gray form) where it is not enabled. When you come back to a page that has saved sessions, a small banner offers to restore one: the newest is preselected, and a dropdown lists the others, bookmarks first by name.

The popup lists every session for the site, with **Restore**, **Copy JSON** and **Delete** (which asks first). **Delete all**, next to the *Recent* heading, removes every session of the site except bookmarked and locked ones, also after asking. The one the open page is recording is marked *recording now*. Restoring never changes the session it restores from: the page records a new one, with the restored values and whatever you type after.

- **☆ Bookmark** a session to keep it for later: it moves to a *Bookmarked* section and you can name it.
- **🔒 Lock** a session to keep it exactly as it is: it can't be deleted, and if the page is still recording it, what you type next goes to a copy. Unlock it to make it ordinary again.

**Pause**, next to Disable, stops saving on the site until you click **Resume**: restore as often as you like without piling up sessions. Resuming saves the open page's session as it is by then, including what you did while paused, since that is what its restore needs.

**All saved sessions**, at the foot of the popup (also the extension's *Options*), opens a page with every session on every site, grouped by site with its state: recording, paused or not enabled. Each session has the same bookmark, lock, copy and delete controls, and **Fields and steps** lists what it holds: each field by its label with the saved value, then the clicks restore replays, marking the ones that sent data. **Open and restore** opens the session's page in a new tab and restores it there; on a site that is not enabled, **Enable** comes first.

The last 20 sessions per site are kept, not counting bookmarked or locked ones. Disabling a site stops recording in its open tabs right away; saved sessions stay.

## How it works

**Recording.** formstash keeps a timeline of what you did: field values, and clicks on buttons and links. The clicks matter because they are what builds dynamic forms: a "+" that adds a row, a "Next" that opens the next step. Fields are compared by polling as well as on events, so values set by widgets (select2, date pickers, masks) are caught too. Each field is keyed by its id, else by name and position, else by its place in the page, so it is found again after a reload.

**Restoring** replays the timeline. Before each step it waits for the field or button to exist, and for a dropdown's option to load. After each step it waits for the page to settle: no request in flight and no DOM changes. Each field is filled by the gentlest method that works, checked, and retried with a stronger one if the value did not stick:

| Field | Methods, in order |
| --- | --- |
| Text | Edit as a person would (`execCommand('insertText')`: trusted input events, masks apply). Then set the value and fire input, keyup, change and blur. |
| Select | Set the value and fire change (select2 and similar follow the hidden select). Falls back to matching the option's text. |
| Checkbox, radio | A click, so the page's handlers run. Then set `checked` and fire change. |
| Rich text editor | A paste event carrying the HTML, which ProseMirror, Quill, CKEditor and Lexical all handle. Then `insertHTML`. Then the markup outright. |
| File | The file's bytes are saved (up to 10 MB) and put back with `DataTransfer`. |

**Clicks that send your data are never replayed on their own.** A small script in the page watches XHR and fetch. A click is marked as sending when, before the next click, it submitted a form, left the page, or started a request that contains something you typed. Buttons whose text reads like a final step (pay, submit, send, confirm, save, and their Portuguese and Spanish forms) are treated the same way even without a request. Restore stops at such a click, highlights the button, and waits for you to click it, ask formstash to click it, skip it, or stop. Clicks that only load data, like a list of countries fetched by POST, are replayed.

## What is never stored

Password fields, hidden fields, and card fields (`autocomplete="cc-*"`, or names and ids like `cvv` or `cardNumber`). To recognize your data in requests, formstash compares against the page's current values, card and password fields included, in memory only. Everything stays in the extension's local storage; nothing is sent anywhere.

## Limits

- Only the top frame of a page. Editors that live in an iframe (TinyMCE in its classic mode) are not covered yet.
- Widgets that have no real form field behind them (some custom dropdowns) and widgets that only accept trusted keyboard and mouse input need real input through `chrome.debugger`. That is planned as an opt-in.
- Captchas are left to you. Their tokens are single-use anyway.
- A page that keeps a request open forever (long polling) makes each restore step wait out its 6 second limit.

## Test

```sh
npm install
npx playwright install chromium
npm test
```

The test fills a form with cloned rows, a dropdown loaded by POST, a rich text field and a file, reloads, restores, and checks that everything came back and that the Save click was not resent. It then checks the toolbar icon's state, that a locked session stays frozen while edits go to a copy, the popup's bookmark, lock, delete and delete all confirmations, restoring an older session picked from the banner, and that pausing saves nothing while restore still works. Set `CHROME` to a Chromium or Chrome for Testing binary to use another build.

The icons are drawn by `icons.js`. After changing it, run `npm run icons` to rewrite the PNGs in `icons/`.

## License

MIT. See [LICENSE](LICENSE).
