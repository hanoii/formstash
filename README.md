# formstash

A Chrome extension that saves what you type into web forms and restores it, after a reload, a crash or a submit that failed. It works on any form without site-specific code, and it runs only on the sites you enable.

## Install

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. On a site with a form, open the formstash popup and click **Enable on this site**.

After editing the code, click the reload icon on the extension's card, then reload the page. Popup changes show the next time the popup opens.

## Use

Fill the form as usual. Every page load is a session, saved as you type. When you come back to a page that has a saved session, a small banner offers to restore it. The popup lists every session for the site, with **Restore**, **Copy JSON** and **Delete**. The last 20 sessions per site are kept.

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

The test fills a form with cloned rows, a dropdown loaded by POST, a rich text field and a file, reloads, restores, and checks that everything came back and that the Save click was not resent. Set `CHROME` to a Chromium or Chrome for Testing binary to use another build.
