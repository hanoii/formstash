// The toolbar icon for each state, drawn on a canvas. Used by background.js
// at run time and by tools/make-icons.js to write the static PNGs.
//   on:     a red record dot in a ring (recording)
//   paused: an amber disc with two pause bars
//   off:    a hollow gray circle (not enabled here)
// `var` so the file can be loaded with importScripts or injected into a page.
var drawIcon = (state, size) => {
  const canvas = new OffscreenCanvas(size, size);
  const g = canvas.getContext('2d');
  const c = size / 2;
  const circle = (r) => {
    g.beginPath();
    g.arc(c, c, r, 0, 2 * Math.PI);
  };

  if (state === 'on') {
    circle(size * 0.43);
    g.lineWidth = size * 0.09;
    g.strokeStyle = '#dc2626';
    g.stroke();
    circle(size * 0.25);
    g.fillStyle = '#dc2626';
    g.fill();
  } else if (state === 'paused') {
    circle(size * 0.47);
    g.fillStyle = '#d97706';
    g.fill();
    g.fillStyle = '#ffffff';
    const w = size * 0.13;
    const h = size * 0.42;
    const top = c - h / 2;
    g.fillRect(c - w * 1.6, top, w, h);
    g.fillRect(c + w * 0.6, top, w, h);
  } else {
    circle(size * 0.38);
    g.lineWidth = size * 0.12;
    g.strokeStyle = '#94a3b8';
    g.stroke();
  }
  return canvas;
};
