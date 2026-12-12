// End-to-end: red eyes found by the face finder (MediaPipe, in the page), fixed by hand, and saved.
// Fixture: "Severe red eye.jpg" from Wikimedia Commons, public domain
// (https://commons.wikimedia.org/wiki/File:Severe_red_eye.jpg), 540x414, both pupils red.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, 'fixtures/red-eye.jpg');
const EYES = [[144, 105], [269, 101]];   // pupil centres in the fixture

test.beforeEach(async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // MediaPipe logs its own progress through console.error ("INFO: …", glog lines "I1212 …"): not errors
  const mediapipeLog = /^(INFO:|[IW]\d{4} )/;
  page.on('console', (m) => { if (m.type() === 'error' && !mediapipeLog.test(m.text())) errors.push(m.text()); });
  page.errors = errors;
  await page.goto('index.html');
});
test.afterEach(async ({ page }) => { expect(page.errors).toEqual([]); });

async function load(page) {
  await page.setInputFiles('#pickFiles', FIXTURE);
  await page.waitForFunction(() => window.__es70 && __es70.photos.length === 1 && __es70.photos[0].w);
  await expect(page.locator('#preview')).toBeVisible();
}
const eyeCount = (page) => page.evaluate(() => (__es70.photos[0].eyes || []).length);

// how red each pupil is in a JPEG (average over a small disc)
const rednessAt = (page, bytes) => page.evaluate(async ({ bytes, eyes }) => {
  const bmp = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }));
  const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
  const ctx = c.getContext('2d'); ctx.drawImage(bmp, 0, 0);
  return eyes.map(([x, y]) => {
    const d = ctx.getImageData(x - 3, y - 3, 7, 7).data;
    let s = 0;
    for (let i = 0; i < d.length; i += 4) s += RedEye.redness(d[i], d[i + 1], d[i + 2]);
    return s / (d.length / 4);
  });
}, { bytes: Array.from(bytes), eyes: EYES });

test('Find red eyes fixes both pupils, and the saved photo has no red left', async ({ page }) => {
  await load(page);
  const before = await rednessAt(page, readFileSync(FIXTURE));
  for (const r of before) expect(r).toBeGreaterThan(0.5);

  await page.click('#reFind');
  await expect(page.locator('#reHint')).toHaveText('2 eyes fixed on this photo.', { timeout: 30_000 });
  await expect(page.locator('.tile .badge', { hasText: 'eyes' })).toBeVisible();

  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#saveOne')]);
  const after = await rednessAt(page, readFileSync(await dl.path()));
  for (const r of after) expect(r).toBeLessThan(0.12);
});

test('by hand: a click fixes a pupil and a second click undoes it', async ({ page }) => {
  await load(page);
  await page.click('#reMark');
  await expect(page.locator('#reMark')).toHaveAttribute('aria-pressed', 'true');
  const box = await page.locator('#preview').boundingBox();
  const [x, y] = EYES[0];
  const click = () => page.mouse.click(box.x + (x / 540) * box.width, box.y + (y / 414) * box.height);

  await click();
  await expect.poll(() => eyeCount(page)).toBe(1);
  const eye = await page.evaluate(() => __es70.photos[0].eyes[0]);
  expect(eye.kind).toBe('red');
  expect(Math.abs(eye.x * 540 - x)).toBeLessThan(3);

  await click();
  await expect.poll(() => eyeCount(page)).toBe(0);

  // a click on the cheek finds nothing and says so
  await page.mouse.click(box.x + 0.5 * box.width, box.y + 0.6 * box.height);
  await expect(page.locator('#reHint')).toContainText('No red or glowing pupil there');
  expect(await eyeCount(page)).toBe(0);

  await page.keyboard.press('Escape');
  await expect(page.locator('#reMark')).toHaveAttribute('aria-pressed', 'false');
});

test('with "every photo" on, a photo is fixed as soon as it is shown; reset drops the fixes', async ({ page }) => {
  await page.check('#reAuto');
  await load(page);
  await expect.poll(() => eyeCount(page), { timeout: 30_000 }).toBe(2);
  // the setting is remembered
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('es70-toolkit-settings')).redeye.auto)).toBe(true);

  await page.click('#resetAll');
  expect(await page.evaluate(() => __es70.photos[0].eyes)).toBeUndefined();
  await expect(page.locator('#reAuto')).not.toBeChecked();
});
