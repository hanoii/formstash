// The toolbar icon for each state, drawn on a canvas: a form (a sheet with
// field lines) with the state as a badge in the bottom-right corner.
//   on:     blue form, red record dot (recording)
//   paused: blue form, amber pause badge
//   off:    gray form, hollow gray circle (not enabled here)
// Used by background.js at run time and by tools/make-icons.js to write the
// static PNGs. `var` so it can be loaded with importScripts or into a page.
var drawIcon = (state, size) => {
  const canvas = new OffscreenCanvas(size, size);
  const g = canvas.getContext('2d');
  const u = (n) => n * size; // sizes as fractions of the icon

  const roundRect = (x, y, w, h, r) => {
    g.beginPath();
    g.roundRect(u(x), u(y), u(w), u(h), u(r));
  };
  const circle = (cx, cy, r) => {
    g.beginPath();
    g.arc(u(cx), u(cy), u(r), 0, 2 * Math.PI);
  };

  // The form: a sheet with three field lines, the last one shorter.
  roundRect(0.06, 0.02, 0.7, 0.86, 0.1);
  g.fillStyle = state === 'off' ? '#64748b' : '#2563eb';
  g.fill();
  g.fillStyle = '#ffffff';
  for (const [y, w] of [
    [0.18, 0.44],
    [0.37, 0.44],
    [0.56, 0.24],
  ]) {
    roundRect(0.17, y, w, 0.1, 0.05);
    g.fill();
  }

  // Cut a transparent ring around the badge, so it reads on any toolbar.
  const bx = 0.73;
  const by = 0.73;
  g.save();
  g.globalCompositeOperation = 'destination-out';
  circle(bx, by, 0.3);
  g.fill();
  g.restore();

  if (state === 'on') {
    circle(bx, by, 0.23);
    g.fillStyle = '#dc2626';
    g.fill();
  } else if (state === 'paused') {
    circle(bx, by, 0.24);
    g.fillStyle = '#d97706';
    g.fill();
    g.fillStyle = '#ffffff';
    roundRect(bx - 0.1, by - 0.11, 0.065, 0.22, 0.02);
    g.fill();
    roundRect(bx + 0.035, by - 0.11, 0.065, 0.22, 0.02);
    g.fill();
  } else {
    circle(bx, by, 0.17);
    g.lineWidth = u(0.08);
    g.strokeStyle = '#94a3b8';
    g.stroke();
  }
  return canvas;
};
