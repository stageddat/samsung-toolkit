// Red-eye correction on synthetic eyes: the red goes, the catchlight, iris and skin stay, healthy eyes
// (also reddish-brown ones) are never touched, and glowing pet eyes get a dark pupil with a catchlight.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = globalThis.window || {};
vm.runInThisContext(readFileSync(join(root, 'js/redeye.js'), 'utf8'));
const RedEye = window.RedEye;

const SKIN = [214, 160, 135], SCLERA = [235, 232, 228];
const C = 60;   // eye centre

// A 120x120 eye: skin, sclera, iris (radius 20), pupil (radius 9) and a catchlight, with soft edges and noise.
function eye({ iris = [95, 120, 125], pupil = [205, 32, 38], catchlight = true } = {}) {
  const W = 120, H = 120, data = new Uint8ClampedArray(W * H * 4);
  let seed = 7;
  const noise = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed / 0x7fffffff - 0.5) * 6; };
  const cover = (d, r) => Math.min(1, Math.max(0, r - d + 0.5));   // 1 px soft edge
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const dx = x + 0.5 - C, dy = y + 0.5 - C, d = Math.hypot(dx, dy);
    const inEye = cover(Math.hypot(dx / 1.9, dy), 22);
    let px = SKIN.map((v, i) => v + (SCLERA[i] - v) * inEye);
    const ir = cover(d, 20) * inEye;
    px = px.map((v, i) => v + (iris[i] - v) * ir);
    const pu = cover(d, 9);
    px = px.map((v, i) => v + (pupil[i] - v) * pu);
    if (catchlight) {
      const cl = cover(Math.hypot(x + 0.5 - (C - 3), y + 0.5 - (C - 3)), 2);
      px = px.map((v) => v + (250 - v) * cl);
    }
    const n = noise(), p = (y * W + x) * 4;
    data[p] = px[0] + n; data[p + 1] = px[1] + n; data[p + 2] = px[2] + n; data[p + 3] = 255;
  }
  return { data, width: W, height: H };
}

const at = (img, x, y) => { const p = (y * img.width + x) * 4; return [img.data[p], img.data[p + 1], img.data[p + 2]]; };
const luma = ([r, g, b]) => 0.299 * r + 0.587 * g + 0.114 * b;
// average over a ring of radii [r0, r1) around the centre
function ring(img, r0, r1, f) {
  let s = 0, n = 0;
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    const d = Math.hypot(x + 0.5 - C, y + 0.5 - C);
    if (d >= r0 && d < r1) { s += f(at(img, x, y)); n++; }
  }
  return s / n;
}
const redness = ([r, g, b]) => RedEye.redness(r, g, b);
// pupil brightness, away from the catchlight (up-left of the centre)
const pupilLuma = (img) => [[5, 2], [-2, 5], [4, -1], [2, 6], [6, 4]].reduce((s, [dx, dy]) => s + luma(at(img, C + dx, C + dy)), 0) / 5;
const changed = (a, b) => { let n = 0; for (let i = 0; i < a.data.length; i++) if (Math.abs(a.data[i] - b.data[i]) > 2) n++; return n; };

test('a red pupil becomes a dark, neutral pupil', () => {
  const img = eye();
  assert.ok(ring(img, 0, 6, redness) > 0.6);
  const r = RedEye.fix(img, { x: C, y: C, r: 20 });
  assert.equal(r.kind, 'red');
  assert.ok(Math.abs(r.x - C) < 1.5 && Math.abs(r.y - C) < 1.5);
  assert.ok(ring(img, 4, 7, redness) < 0.05, 'no red left in the pupil');
  assert.ok(pupilLuma(img) < 45, `the pupil is dark (${pupilLuma(img).toFixed(1)})`);
  assert.ok(ring(img, 9.5, 11, redness) < 0.1, 'no red halo at the edge');
});

test('the catchlight, iris and skin are left alone', () => {
  const before = eye(), img = eye();
  RedEye.fix(img, { x: C, y: C, r: 20 });
  assert.ok(luma(at(img, C - 4, C - 4)) > 200, 'catchlight still bright');
  for (const [r0, r1] of [[13, 19], [26, 40]]) {
    const a = ring(before, r0, r1, luma), b = ring(img, r0, r1, luma);
    assert.ok(Math.abs(a - b) < 1.5, `ring ${r0}-${r1} unchanged (${a.toFixed(1)} -> ${b.toFixed(1)})`);
  }
});

test('the darken and pupil size settings work', () => {
  const light = eye(), dark = eye(), big = eye(), small = eye();
  RedEye.fix(light, { x: C, y: C, r: 20 }, { darken: 0 });
  RedEye.fix(dark, { x: C, y: C, r: 20 }, { darken: 1 });
  assert.ok(pupilLuma(dark) < pupilLuma(light) - 10);
  RedEye.fix(big, { x: C, y: C, r: 20 }, { pupil: 1.4 });
  RedEye.fix(small, { x: C, y: C, r: 20 }, { pupil: 0.6 });
  assert.ok(changed(big, eye()) > changed(small, eye()));
});

test('a healthy eye is not touched', () => {
  for (const iris of [[95, 120, 125], [70, 45, 25]]) {
    const img = eye({ iris, pupil: [14, 12, 12] });
    assert.equal(RedEye.fix(img, { x: C, y: C, r: 20 }), null);
    assert.equal(changed(img, eye({ iris, pupil: [14, 12, 12] })), 0);
  }
});

test('a reddish-brown iris around a black pupil is not a red eye', () => {
  const img = eye({ iris: [112, 46, 36], pupil: [16, 12, 12] });
  assert.equal(RedEye.check(img, { x: C, y: C, r: 20 }, 'red'), null);
  assert.equal(RedEye.fix(img, { x: C, y: C, r: 20, kind: 'red' }), null);
});

test('a dim red pupil is still found', () => {
  const img = eye({ pupil: [120, 38, 40] });
  assert.equal(RedEye.check(img, { x: C, y: C, r: 20 }, 'red').kind, 'red');
});

test('a glowing pet eye gets a new dark pupil with a catchlight', () => {
  const img = eye({ iris: [120, 80, 40], pupil: [236, 226, 150], catchlight: false });
  const r = RedEye.fix(img, { x: C, y: C, r: 20 });
  assert.equal(r.kind, 'glow');
  assert.ok(ring(img, 0, 2, luma) < 70, 'the middle is dark');
  // the new catchlight, up and to the left of the centre
  let bright = 0;
  for (let y = C - 7; y < C; y++) for (let x = C - 7; x < C; x++) if (luma(at(img, x, y)) > 180) bright++;
  assert.ok(bright >= 1, 'a catchlight was added');
  const none = eye({ iris: [120, 80, 40], pupil: [236, 226, 150], catchlight: false });
  RedEye.fix(none, { x: C, y: C, r: 20 }, { catchlight: false });
  assert.ok(ring(none, 0, 6, luma) < 70);
});

test('a click near the pupil finds it; a click on skin finds nothing', () => {
  const img = eye();
  const e = RedEye.locate(img, C + 5, C - 4, 22);
  assert.equal(e.kind, 'red');
  assert.ok(Math.hypot(e.x - C, e.y - C) < 1.5);
  assert.ok(e.r > 9 && e.r < 20, `radius ${e.r}`);
  assert.equal(RedEye.locate(img, 10, 10, 22), null);
});

test('nothing outside the eye changes', () => {
  const img = eye(), before = eye();
  RedEye.fix(img, { x: C, y: C, r: 20 });
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    if (Math.hypot(x + 0.5 - C, y + 0.5 - C) <= 23) continue;
    assert.deepEqual(at(img, x, y), at(before, x, y));
  }
});

test('an eye at the picture border does not throw', () => {
  const img = eye();
  assert.doesNotThrow(() => RedEye.fix(img, { x: 2, y: 2, r: 20 }));
  assert.doesNotThrow(() => RedEye.fix(img, { x: 119, y: 60, r: 20 }));
  assert.doesNotThrow(() => RedEye.locate(img, 0, 0, 22));
});
