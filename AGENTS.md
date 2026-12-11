# formstash

Chrome extension (Manifest V3), plain JavaScript, no build step. See README.md for what it does and how.

## Files

- `background.js`: the granted optional host permissions are the list of enabled sites; it registers the content scripts for exactly those origins and injects them into open tabs when a site is enabled.
- `icons.js`: draws the toolbar icon for each state (recording, paused, off); the background draws them at run time, `tools/make-icons.js` (`npm run icons`) writes the static PNGs in `icons/`.
- `hook.js`: runs in the page's MAIN world at `document_start`. Counts XHR/fetch on `<html data-fs-*>` and announces each request (method, URL, body text) with a `formstash:request` event.
- `content.js`: recording (timeline of field values and clicks, plus each field's label for display), restore (replay with escalating fill methods), and the shadow-DOM banner.
- `lib.js`: session storage, shared by the content script and the extension pages. Declared with `var` so injecting it twice does not throw. A session (`fs:s:<id>`) is written only by the page recording it; the user's bookmark, name and lock live apart (`fs:m:<id>`) so those saves can't overwrite them.
- `popup.html`, `popup.js`: enable or disable the current site; list, restore, bookmark, lock, copy and delete sessions. `popup.html?tab=<id>` aims it at another tab (used by the test).
- `manage.html`, `manage.js`: the sessions page (the extension's options page): every session on every site, grouped by site, with its fields and clicks; opens a session's page in a new tab and restores it there.
- `ui.js`, `ui.css`: the session row (bookmark, name, lock, restore, copy, delete, fields and steps), shared by the popup and the sessions page.

## Rules

- No site-specific code. A form that does not restore is fixed with a generic method, or documented as a limit.
- Restore never clicks on its own a recorded click marked `sends`. When unsure, mark it `sends`.
- Never store passwords, hidden inputs or card fields. Comparing against them in memory is fine.
- Test with `npm test` after changing recording or restore.
