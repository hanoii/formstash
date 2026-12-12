# formstash

[![test](https://github.com/hanoii/formstash/actions/workflows/test.yml/badge.svg)](https://github.com/hanoii/formstash/actions/workflows/test.yml)

formstash is a Chrome extension that saves what you type into web forms and puts it back after a reload, a crash, or a submit that failed. It handles forms with several steps and forms that grow as you fill them. It works on any form without site-specific code, runs only on the sites you enable, and keeps everything in your browser.

## What is never stored

Password fields, also once a "show password" button reveals them, text fields a page masks like one, and fields named like one (`password`, `pwd`, `senha`). Hidden fields. Card fields (`autocomplete="cc-*"`, or names like `cvv` or `cardNumber`), and any field holding what looks like a card number. For a click that sent data, only the request's method and site are kept, never its address.

> [!WARNING]
> Keeping passwords out is a best effort, not a guarantee. Some "show password" buttons replace the field with a new one; formstash catches that when the new field shares the old one's name or id, or holds what you typed as the password, but a page could still slip one past it. Saved sessions are plain data in your browser's extension storage. On a shared computer, or for passwords that matter, pause or disable formstash on that site.

Nothing is sent anywhere.

## Install

No build step: Chrome 111 or newer (or Brave) loads this folder as it is.

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. On a site with a form, open the formstash popup and click **Enable on this site**.

## Use

Fill the form as usual. Each page load is a session, saved as you type. When you come back to a page with saved sessions, a banner offers to restore one (the newest is preselected). Restoring never changes the saved session: the page records a new one. A session restores only on its own site, and asks first if it was saved on another page.

The toolbar icon shows a red dot where formstash is recording, an amber pause where the site is paused, and a gray circle where it is off.

**The popup** lists the current site's sessions, with **Restore**, **Copy JSON** and **Delete**. **☆** bookmarks a session so you can name it. **🔒** locks it: it can't be deleted, and new typing goes to a copy. **Pause** stops saving on the site until **Resume**. **Disable** stops recording there. The 20 most recent sessions per site are kept, plus bookmarked and locked ones.

**All saved sessions**, at the foot of the popup, lists every site's sessions, with the fields and clicks each holds. **Open and restore** opens a session's page in a new tab and restores it.

### Suggest recording on long forms

An option at the top of **All saved sessions**, for when you'd rather not enable sites ahead of time. It needs access to all sites. On sites you haven't enabled, formstash only watches, in memory, saving nothing. When you start typing in a form with many fields, it asks:

- **Record this site** enables the site and saves everything since the page loaded, clicks included.
- **Not now** hides the question for this page.
- **Never on this site** stops asking there, even if you later enable and disable the site. Undo it from the sessions page.

Turning it off gives back the access to all sites and asks Chrome to keep access to the sites you enabled.

## How it works

formstash records a timeline: field values and your clicks on buttons and links, since clicks are what add rows or open the next step. Restoring replays it, waiting for each field or button to exist and for the page to settle between steps. Each field is filled the gentlest way first (typing as a person would, then leaving with Tab), and a stronger method is tried only if the value didn't stick.

**Clicks that sent your data are never replayed on their own.** A small script watches what the page sends. A click is marked as sending if it submitted a form, left the page, or started a request containing something you typed. Buttons that read like a last step (pay, submit, send, confirm, save) count too, and so does any click formstash can't judge. A restore stops at those clicks and highlights the button: click it yourself, or choose **Click it for me**, **Continue** or **Stop**.

## Limits

- Only the top frame is covered: editors inside an iframe are not.
- Widgets with no real form field behind them, or that accept only real keyboard and mouse input, are not restored.
- A click that sends data only after a pause, or values under 3 characters, are not recognized as sending.
- Files are kept up to 10 MB per field.
- Captchas are left to you.
- The banner's buttons work only while it is fully visible. A page element covering it, or a page-wide filter (some dark-mode extensions add one), keeps them disabled.

## Development

After editing, reload the extension in `chrome://extensions`, then the page you test on.

```sh
npm install
npx playwright install chromium
npm test
```

GitHub Actions runs it on every push and pull request. The end-to-end test fills, reloads and restores forms, and checks sends detection, the popup, the sessions page and suggest mode. Set `CHROME` to use another Chromium build. `npm run icons` redraws the PNGs in `icons/` from `icons.js`.

## License

MIT. See [LICENSE](LICENSE).
