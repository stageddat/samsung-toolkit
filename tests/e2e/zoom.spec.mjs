// End-to-end: zoom and move around the whole-photo view like in Photoshop, and keep the tools that
// point at the photo (red eyes by hand) working while zoomed in.
import { test, expect } from '@playwright/test';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const BIG = join(here, 'fixtures/SAM_0001.JPG');        // 4000x3000
const RED = join(here, 'fixtures/red-eye.jpg');         // 540x414, pupil at (144, 105)

test.beforeEach(async ({ page }) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/^(INFO:|[IW]\d{4} )/.test(m.text())) errors.push(m.text()); });
  page.errors = errors;
  await page.goto('index.html');
});
test.afterEach(async ({ page }) => { expect(page.errors).toEqual([]); });

async function load(page, file) {
  await page.setInputFiles('#pickFiles', file);
  await page.waitForFunction(() => window.__es70 && __es70.photos.length === 1 && __es70.photos[0].w);
  await expect(page.locator('#preview')).toBeVisible();
}
const state = (page) => page.evaluate(() => ({ zoom: __es70.zoom, view: { ...__es70.viewRect } }));
// the picture point (fractions) under a screen point
const picAt = (page, x, y) => page.evaluate(([x, y]) => {
  const r = document.querySelector('#preview').getBoundingClientRect(), v = __es70.viewRect;
  return [v.x + ((x - r.left) / r.width) * v.w, v.y + ((y - r.top) / r.height) * v.h];
}, [x, y]);
// wait until the preview shows the current zoom (it is redrawn after a short delay)
const settle = async (page) => {
  await page.waitForTimeout(250);
  await page.waitForFunction(() => document.querySelector('#busy').hidden);
};

test('Ctrl + wheel zooms around the pointer; Ctrl+0 fits, Ctrl+1 is 100 %', async ({ page }) => {
  await load(page, BIG);
  // (while the picture is narrower than the screen it stays centred, like in Photoshop: start from 100 %,
  // where it fills the screen, to check that the point under the pointer stays put)
  await page.keyboard.press('Control+1');
  await settle(page);
  const box = await page.locator('#preview').boundingBox();
  const x = box.x + box.width * 0.3, y = box.y + box.height * 0.6;
  const before = await picAt(page, x, y);

  await page.mouse.move(x, y);
  await page.keyboard.down('Control');
  for (let i = 0; i < 4; i++) await page.mouse.wheel(0, -200);
  await page.keyboard.up('Control');
  await settle(page);
  const s = await state(page);
  expect(s.zoom).toBeGreaterThan(5);
  await expect(page.locator('#zoomBtn')).toHaveText(/^\d+%$/);
  // the point under the pointer stayed under it
  const after = await picAt(page, x, y);
  expect(Math.abs(after[0] - before[0])).toBeLessThan(0.01);
  expect(Math.abs(after[1] - before[1])).toBeLessThan(0.01);

  await page.keyboard.press('Control+0');
  await settle(page);
  expect((await state(page)).zoom).toBeNull();
  await expect(page.locator('#zoomBtn')).toHaveText('Fit');

  await page.keyboard.press('Control+1');
  await settle(page);
  expect((await state(page)).zoom).toBe(1);
  // at 100 % one canvas pixel is one pixel of the photo
  const c = await page.evaluate(() => { const c = document.querySelector('#preview'); return { w: c.width, vw: __es70.viewRect.w }; });
  expect(Math.round(c.w / c.vw)).toBe(4000);
});

test('dragging and the wheel move around when zoomed in', async ({ page }) => {
  await load(page, BIG);
  await page.keyboard.press('Control+1');
  await settle(page);
  const v0 = (await state(page)).view;
  const box = await page.locator('#preview').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 200, box.y + box.height / 2 + 100, { steps: 5 });
  await page.mouse.up();
  await settle(page);
  const v1 = (await state(page)).view;
  expect(v1.x).toBeLessThan(v0.x);   // dragging right shows what is to the left
  expect(v1.y).toBeLessThan(v0.y);
  await page.mouse.wheel(0, 300);
  await settle(page);
  expect((await state(page)).view.y).toBeGreaterThan(v1.y);
  // the view never leaves the picture
  for (let i = 0; i < 20; i++) await page.mouse.wheel(0, 3000);
  await settle(page);
  const v2 = (await state(page)).view;
  expect(v2.y + v2.h).toBeLessThanOrEqual(1.0001);
});

test('double click goes to 100 % and back to fit', async ({ page }) => {
  await load(page, BIG);
  const box = await page.locator('#preview').boundingBox();
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  await settle(page);
  expect((await state(page)).zoom).toBe(1);
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  await settle(page);
  expect((await state(page)).zoom).toBeNull();
});

test('fixing a red eye by hand works while zoomed in', async ({ page }) => {
  await load(page, RED);
  // zoom 4x around the pupil, then click it
  const box = await page.locator('#preview').boundingBox();
  const ex = box.x + (144 / 540) * box.width, ey = box.y + (105 / 414) * box.height;
  await page.evaluate(([x, y]) => __es70.setZoom(4, x, y), [ex, ey]);
  await settle(page);
  expect((await state(page)).zoom).toBe(4);
  await page.click('#reMark');
  // where the pupil is now on screen
  const pt = await page.evaluate(() => {
    const r = document.querySelector('#preview').getBoundingClientRect(), v = __es70.viewRect;
    return [r.left + ((144 / 540 - v.x) / v.w) * r.width, r.top + ((105 / 414 - v.y) / v.h) * r.height];
  });
  await page.mouse.click(pt[0], pt[1]);
  await expect.poll(() => page.evaluate(() => (__es70.photos[0].eyes || []).length)).toBe(1);
  const e = await page.evaluate(() => __es70.photos[0].eyes[0]);
  expect(Math.abs(e.x * 540 - 144)).toBeLessThan(2);
  expect(Math.abs(e.y * 414 - 105)).toBeLessThan(2);
});
