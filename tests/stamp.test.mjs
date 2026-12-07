// Stamp geometry: the stamp must always land fully inside the picture,
// whatever the size, position, format, orientation or crop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = globalThis.window || {};
vm.runInThisContext(readFileSync(join(root, 'font.js'), 'utf8'));
vm.runInThisContext(readFileSync(join(root, 'js/stamp.js'), 'utf8'));
const Stamp = window.Stamp;

const T = Date.UTC(2026, 11, 5, 19, 20, 45);
const formats = [
  { format: 'DMY', content: 'datetime', clock: '12' },
  { format: 'YMD', content: 'datetime', clock: '24' },
  { format: 'MDY', content: 'date', clock: '12' },
];

test('camera position at 100 % matches the camera', () => {
  const b = Stamp.bounds(4000, 3000, T, { ...formats[0], position: 'camera', size: 100 });
  assert.equal(Math.round(b.x), 2648);
  assert.equal(Math.round(b.y + b.h), 2760);
});

test('camera position starts at the camera spot whatever the text (AM is wider than PM)', () => {
  for (const h of [1, 13]) {
    const t = Date.UTC(2010, 0, 1, h, 31);
    const b = Stamp.bounds(4000, 3000, t, { ...formats[0], position: 'camera', size: 100 });
    assert.equal(Math.round(b.x), 2648, Stamp.stampText(t, formats[0]));
  }
});

test('the removal search region covers the whole stamp at the camera spot', () => {
  const R = Stamp.stampRegion(4000, 3000);
  const b = Stamp.bounds(4000, 3000, T, { ...formats[0], position: 'camera', size: 100 });
  assert.ok(R.x0 <= b.x - 40 && R.x1 >= b.x + b.w);
});

test('bigger camera stamps grow to the left and keep the baseline', () => {
  const base = Stamp.bounds(4000, 3000, T, { ...formats[0], position: 'camera', size: 100 });
  const big = Stamp.bounds(4000, 3000, T, { ...formats[0], position: 'camera', size: 150 });
  assert.ok(big.x < base.x);
  assert.ok(Math.abs(big.y + big.h - (base.y + base.h)) < 1);
});

test('the stamp always fits inside the picture', () => {
  // [W, H, uncrop]: landscape, portrait, 1:1 and 16:9 crops of a 4000x3000 frame, a small resize
  const frames = [[4000, 3000, 1], [3000, 4000, 1], [3000, 3000, 4 / 3], [4000, 2250, 1], [1024, 768, 1], [2250, 4000, 1]];
  const positions = ['camera', 'br', 'bl', 'tr', 'tl', 'custom'];
  for (const [W, H, uncrop] of frames) for (const position of positions) for (const f of formats) {
    for (let size = 40; size <= 200; size += 20) for (const [cx, cy] of [[0, 0], [1, 1], [0.5, 0.5], [0.99, 0.01]]) {
      const b = Stamp.bounds(W, H, T, { ...f, position, size, cx, cy, uncrop });
      const where = `${W}x${H} ${position} ${f.format}/${f.content} ${size}% (${cx},${cy})`;
      assert.ok(b.x >= -0.5 && b.y >= -0.5, where + ' starts outside');
      assert.ok(b.x + b.w <= W + 0.5 && b.y + b.h <= H + 0.5, where + ' ends outside');
    }
  }
});

test('when the camera spot does not fit, the stamp keeps a right margin', () => {
  const b = Stamp.bounds(3000, 3000, T, { ...formats[0], position: 'camera', size: 100, uncrop: 4 / 3 });
  assert.ok(3000 - (b.x + b.w) >= 100);
});

test('a crop keeps the stamp at the size of the uncropped photo', () => {
  const full = Stamp.bounds(4000, 3000, T, { ...formats[0], position: 'br', size: 100 });
  const square = Stamp.bounds(3000, 3000, T, { ...formats[0], position: 'br', size: 100, uncrop: 4 / 3 });
  assert.ok(Math.abs(full.w - square.w) < 0.5);
});
