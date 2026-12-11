# formstash

formstash is a Chrome extension that saves what you type into web forms and puts it back when you need it: after a reload, a crash, or a submit that failed. It also handles forms with several steps and forms that grow as you fill them.

It works on any form without site-specific code, runs only on the sites you enable, and keeps what it saves in your browser.

## Install

There is no build step: Chrome 111 or newer (or Brave) loads this folder as it is.

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. Go to a site with a form, open the formstash popup from the toolbar, and click **Enable on this site**.

Recording starts right away, in the tabs you already have open on that site too.

## Everyday use

Fill the form as usual. Each page load is a session, saved as you type from the first field you change. When you come back to a page that has saved sessions, a small banner in the corner offers to restore one. If there are several, the newest is preselected and a dropdown lists the rest, bookmarks first. Click **Restore**, and at the end the banner tells you how many fields were filled and names any it could not restore.

Restoring never changes the session it restores from: the page records a new one, with the restored values and whatever you type after. A session restores only on its own site, and asks first when it was saved on another page of it.

The toolbar icon, a small form, shows the state of each tab: a red dot where formstash is recording, an amber pause sign where the site is paused, and a gray form with a hollow circle where it is not enabled.

### The popup

The popup lists the sessions saved for the current site. The one the open page is recording is marked *recording now*. Each session has:

- **Restore**, **Copy JSON** and **Delete**, which asks first.
- **☆** to bookmark it: it moves to a *Bookmarked* section, where you can name it.
- **🔒** to lock it, so it stays exactly as it is. A locked session can't be deleted, and if the page is still recording it, what you type next goes to a copy. Click the lock again to unlock it.

**Delete all**, above the recent sessions, removes every session of the site except bookmarked and locked ones, also after asking. Old sessions go on their own: the 20 most recent per site are kept, not counting bookmarked or locked ones.

**Pause** stops saving on the site until you click **Resume**, so you can restore as often as you like without piling up sessions. Resuming saves the open page as it is by then, including what you did while paused.

**Disable** stops recording in the site's open tabs right away. Saved sessions stay.

### All saved sessions

**All saved sessions**, at the foot of the popup, opens a page with every session on every site (the extension's *Options* opens it too). Sessions are grouped by site, each site marked *Recording*, *Paused* or *Not enabled*, with its own **Delete all**.

Every session has the same bookmark, lock, copy and delete controls. **Fields and steps** shows what it holds: each field by its label with the saved value, then the clicks a restore replays, with a mark on the ones that sent data. **Open and restore** opens the session's page in a new tab and restores it there. On a site that is not enabled, click **Enable** first.

### Suggest recording on long forms

Turn this on at the top of the **All saved sessions** page if you'd rather not enable sites ahead of time. formstash then asks Chrome for access to all sites. On a site you haven't enabled, it only watches, keeping what you do in memory and saving nothing. When you start typing in a form with many fields, it asks whether to save what you type there:

- **Record this site** enables the site and saves everything from the moment the page loaded, the clicks you made included.
- **Not now** hides the question for this page.
- **Never on this site** stops asking there. The sessions page lists those sites, and you can undo it from there. Enabling or disabling the site leaves this choice as it is: an enabled site records either way, and once disabled it stays unasked.

Turning it off gives back the access to all sites. Sites you enabled one by one keep theirs.

## How it works

**Recording.** formstash keeps a timeline of what you did: the values of fields, and your clicks on buttons and links. The clicks matter because they are what builds a dynamic form: a "+" that adds a row, a "Next" that opens the next step. Fields are checked on a timer as well as on input events, so values set by widgets (select2, date pickers, masks) are caught too. Each field is identified by its id, else by its name and position, else by its place in the page, so it can be found again after a reload.

**Restoring** replays the timeline. Before each step it waits for the field or button to exist, and for a dropdown's option to load. After each step it waits for the page to settle, meaning no request in flight and no changes to the page. Each field is filled by the gentlest method first, then checked, and a stronger method is tried if the value did not stick:

| Field | Methods, in order |
| --- | --- |
| Text | Edit as a person would (`execCommand('insertText')`, so the page sees real input and masks apply), then leave the field with Tab. If that fails, set the value and fire input, keyup and change. |
| Select | Set the value and fire change (select2 and similar follow the hidden select). If the saved value is not among the options, match the option's text. |
| Checkbox, radio | A click, so the page's handlers run. Then set `checked` and fire change. |
| Rich text editor | A paste event carrying the HTML, which editors handle themselves. If nothing handles it, `insertHTML`. Then the markup outright. |
| File | The file's bytes are saved and put back with `DataTransfer`. |

**Clicks that send your data are never replayed on their own.** A small script in the page watches what it sends: fetch, XHR, beacons, WebSocket messages and forms submitted from script. Each click is watched until a moment after the last request it started has finished. It is marked as sending if, in that time, it submitted a form, left the page, or started a request that contains something you typed, even reformatted (a phone number sent as digits only, a multi-line text sent as JSON). Both clicks of a double click count. Buttons whose text reads like a final step (pay, submit, send, confirm, save, and their Portuguese and Spanish forms) are treated the same way even if no request was seen. When formstash can't tell, it assumes the click sent data: a click still being watched when the page closed, and any click on a page formstash joined after it had loaded (an open tab, when you enable its site). Clicks that only load data, like a list of countries fetched by POST, are replayed.

When a restore reaches a click that sent data, it stops and highlights the button. You can click it yourself, choose **Click it for me**, choose **Continue** to go on without clicking it, or choose **Stop**.

## What is never stored

Password fields, also after a "show password" button turns them into text, and fields named like one (`password`, `pwd`, `senha`). Hidden fields. Card fields (`autocomplete="cc-*"`, or names and ids like `cvv`, `cardNumber` or `expMonth`).

When a click is marked as sending, formstash keeps only the request's method and site as the reason, never its address, which may hold what you typed.

To recognize your data in a request, formstash compares it against the values the page holds at that moment, card and password fields included. That happens in memory only.

Everything is kept in the extension's local storage in your browser. Nothing is sent anywhere.

## Limits

- Only the top frame of a page is covered. Editors that live in an iframe (TinyMCE in its classic mode) are not covered yet.
- Disabled and read-only fields are not recorded, nor a search box with no name or id that filters a list (the search inside a select2 dropdown): what you pick there is saved in the field it serves.
- A click that sends your data only after a pause with no request in between (more than a moment) is not recognized as sending. Neither are values shorter than 3 characters.
- Files are kept up to 10 MB per file field. Larger ones are not saved, and a restore names the field.
- Widgets with no real form field behind them (some custom dropdowns), and widgets that accept only trusted keyboard and mouse input, are not restored. They would need real input through `chrome.debugger`, which is planned as an opt-in.
- Captchas are left to you. Their tokens are single-use anyway.
- A page that keeps a request open forever (long polling) makes each restore step wait out its 6 second limit.

## Development

After editing the code, click the reload icon on the extension's card in `chrome://extensions`, then reload the page you are testing on. Popup changes show the next time the popup opens.

To run the end-to-end test:

```sh
npm install
npx playwright install chromium
npm test
```

It fills a form with cloned rows, a dropdown loaded by POST, a rich text field and a file, then reloads, restores, and checks that everything came back and that the Save click was not sent again. It goes on to check the toolbar icon, locking, bookmarks, the delete confirmations, the banner, pausing and the sessions page. Set `CHROME` to a Chromium or Chrome for Testing binary to use another build.

The icons are drawn by `icons.js`. After changing it, run `npm run icons` to rewrite the PNGs in `icons/`.

## License

MIT. See [LICENSE](LICENSE).
