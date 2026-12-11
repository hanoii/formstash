// Writes the static PNG icons from icons.js: the "off" icon is the toolbar
// default, the record icon is the extension's own (chrome://extensions).
// Run: node tools/make-icons.js   (set CHROME to use another Chromium build)
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const SETS = { off: [16, 32], on: [16, 32, 48, 128] };

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  const page = await browser.newPage();
  await page.addScriptTag({ content: fs.readFileSync(path.join(root, 'icons.js'), 'utf8') });
  for (const [state, sizes] of Object.entries(SETS)) {
    for (const size of sizes) {
      const b64 = await page.evaluate(
        async ([s, n]) => {
          const blob = await drawIcon(s, n).convertToBlob({ type: 'image/png' });
          const bytes = new Uint8Array(await blob.arrayBuffer());
          return btoa(String.fromCharCode(...bytes));
        },
        [state, size],
      );
      const file = path.join(root, 'icons', `${state}-${size}.png`);
      fs.writeFileSync(file, Buffer.from(b64, 'base64'));
      console.log('wrote', path.relative(root, file));
    }
  }
  await browser.close();
})();
