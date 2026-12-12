// ES70 Toolkit: UI, processing pipeline and export.
(function () {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const pad2 = (n) => String(n).padStart(2, '0');
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------------- state ----------------
  // photo: {id, file, name, info, date, dateSrc, thumbUrl, hasStamp, selected, w, h,
  //         rotate, dateOverride (naive ms or null), stampPos ({cx, cy} or null),
  //         eyes (red eyes to fix: [{x, y, r, kind, auto}] as fractions of the camera frame's width/height,
  //               r of its width; undefined = not looked for yet)}
  const photos = [];
  let current = null;
  let view = 'fit';
  let comparing = false;
  let cancelled = false;

  const defaults = () => ({
    date: { mode: 'keep', days: 0, hours: 0, minutes: 0, target: null, refId: null },
    stamp: { action: 'keep', format: 'DMY', content: 'datetime', clock: '12', position: 'camera', size: 100,
      cx: 0.8, cy: 0.9, onRotate: 'frame', dragOne: false },
    adjust: { ...Adjust.DEFAULTS },
    redeye: { auto: false, pupil: 100, darken: 50, catchlight: true },
    preset: 'none',
    out: { size: 'orig', crop: 'none', quality: 92, name: 'same' },
  });
  let S = defaults();

  // remember tool settings between visits (best effort only)
  const STORE_KEY = 'es70-toolkit-settings';
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (saved) {
      Object.assign(S.stamp, saved.stamp || {});
      Object.assign(S.out, saved.out || {});
      Object.assign(S.redeye, saved.redeye || {});
      delete S.out.rotate;   // older versions kept a global rotation
    }
  } catch (e) { /* storage unavailable */ }
  function persist() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify({ stamp: S.stamp, out: S.out, redeye: S.redeye })); } catch (e) { /* ignore */ }
  }

  // ---------------- date helpers ----------------
  function fmtDate(t, withSec) {
    if (t == null) return '—';
    const d = new Date(t);
    return `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}` +
      (withSec ? ':' + pad2(d.getUTCSeconds()) : '');
  }
  function toLocalInput(t) {
    if (t == null) return '';
    const d = new Date(t);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
  }
  function fromLocalInput(v) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(v || '');
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) : null;
  }
  function fmtDelta(ms) {
    const sign = ms < 0 ? '−' : '+';
    let s = Math.round(Math.abs(ms) / 1000);
    const d = Math.floor(s / 86400); s -= d * 86400;
    const h = Math.floor(s / 3600); s -= h * 3600;
    const m = Math.floor(s / 60); s -= m * 60;
    return `${sign}${d} d ${h} h ${m} min${s ? ` ${s} s` : ''}`;
  }
  function delta() {
    if (S.date.mode === 'shift') return (((+S.date.days || 0) * 24 + (+S.date.hours || 0)) * 60 + (+S.date.minutes || 0)) * 60000;
    if (S.date.mode === 'set') {
      const ref = photos.find((p) => p.id === S.date.refId);
      if (ref && ref.date != null && S.date.target != null) return S.date.target - ref.date;
    }
    return 0;
  }
  // a date set for one photo only wins over the shared setting
  const newDate = (p) => (p.dateOverride != null ? p.dateOverride : p.date == null ? null : p.date + delta());

  // ---------------- geometry ----------------
  const CROPS = { none: 0, '3:2': 3 / 2, '16:9': 16 / 9, '1:1': 1 };
  // centred crop on a w x h frame; the ratio is long side : short side, so it follows the photo's orientation
  function cropRect(w, h) {
    const a = CROPS[S.out.crop];
    if (!a) return { x: 0, y: 0, w, h };
    const L = Math.max(w, h), Sh = Math.min(w, h);
    let nl = L, ns = Sh;
    if (L / Sh > a) nl = Math.round(Sh * a); else ns = Math.round(L / a);
    const cw = w >= h ? nl : ns, ch = w >= h ? ns : nl;
    return { x: Math.round((w - cw) / 2), y: Math.round((h - ch) / 2), w: cw, h: ch };
  }
  const rotOf = (p) => (((p && p.rotate) || 0) % 360 + 360) % 360;
  // rotation between the frame the new stamp is drawn on and the output picture
  const stampRot = (p) => (S.stamp.onRotate === 'upright' ? 0 : rotOf(p));
  // size of the unrotated frame for an output picture of W x H (and the other way round)
  const frameDims = (W, H, rot) => (rot === 90 || rot === 270 ? [H, W] : [W, H]);
  // rect {x,y,w,h} on an unrotated fw x fh frame -> same rect on the picture rotated by rot (clockwise)
  function rotRect(r, fw, fh, rot) {
    if (rot === 90) return { x: fh - (r.y + r.h), y: r.x, w: r.h, h: r.w };
    if (rot === 180) return { x: fw - (r.x + r.w), y: fh - (r.y + r.h), w: r.w, h: r.h };
    if (rot === 270) return { x: r.y, y: fw - (r.x + r.w), w: r.h, h: r.w };
    return r;
  }
  // point as a fraction (a,b) of the rotated picture -> fraction (u,v) of the unrotated frame
  function unrotFrac(a, b, rot) {
    if (rot === 90) return [b, 1 - a];
    if (rot === 180) return [1 - a, 1 - b];
    if (rot === 270) return [1 - b, a];
    return [a, b];
  }
  // output scale for the size setting, applied to the cropped picture
  function outputScale(w, h) {
    const L = S.out.size === 'orig' ? Infinity : +S.out.size;
    const c = cropRect(w, h);
    return Math.min(1, L / Math.max(c.w, c.h));
  }
  // stamp options for one photo: per-photo position, 'replace' always at the camera's spot
  function stampOpts(p, w, h) {
    const c = cropRect(w, h);
    const o = { ...S.stamp, uncrop: Math.max(w, h) / Math.max(c.w, c.h) };
    if (S.stamp.action === 'replace') { o.position = 'camera'; o.size = 100; }
    else if (p.stampPos) { o.position = 'custom'; o.cx = p.stampPos.cx; o.cy = p.stampPos.cy; }
    return o;
  }

  // ---------------- loading ----------------
  let nextId = 1;
  async function addFiles(fileList) {
    const files = Array.from(fileList).filter((f) => /\.jpe?g$/i.test(f.name) || f.type === 'image/jpeg');
    if (!files.length) return;
    const pathOf = (f) => f.webkitRelativePath || f.name;
    const known = new Set(photos.map((p) => pathOf(p.file) + ':' + p.file.size));
    for (const file of files) {
      const key = pathOf(file) + ':' + file.size;
      if (known.has(key)) continue;
      known.add(key);
      const head = new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer());
      let info;
      try { info = Exif.read(head); } catch (e) { continue; }   // not a valid JPEG
      const p = { id: nextId++, file, name: file.name, info, selected: false, hasStamp: null,
        date: info.date, dateSrc: info.date != null ? 'exif' : 'file', rotate: 0, dateOverride: null, stampPos: null };
      if (p.date == null) p.date = Exif.naiveFromLocal(file.lastModified);
      const tb = Exif.thumbnailBlob(head, info);
      p.thumbUrl = tb ? URL.createObjectURL(tb) : null;
      photos.push(p);
    }
    photos.sort((a, b) => pathOf(a.file).localeCompare(pathOf(b.file), undefined, { numeric: true }));
    renderGrid();
    if (!current && photos.length) setCurrent(photos[0]);
    updateButtons();
    scanQueue();
  }

  // Background work: thumbnails for files without one, and stamp detection.
  let scanning = false;
  async function scanQueue() {
    if (scanning) return;
    scanning = true;
    try {
      for (const p of photos) {
        if (p.hasStamp !== null && p.thumbUrl) continue;
        try {
          const bmp = await createImageBitmap(p.file);
          p.w = bmp.width; p.h = bmp.height;
          if (!p.thumbUrl) {
            const c = document.createElement('canvas');
            const k = 240 / Math.max(bmp.width, bmp.height);
            c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
            c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
            p.thumbUrl = c.toDataURL('image/jpeg', 0.8);
          }
          if (p.hasStamp === null) {
            // only the stamp band is needed: decode just that strip into a small canvas
            const R = Stamp.stampRegion(bmp.width, bmp.height);
            const c = document.createElement('canvas');
            c.width = bmp.width; c.height = bmp.height;
            const ctx = c.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(bmp, R.x0, R.y0, R.x1 - R.x0, R.y1 - R.y0, R.x0, R.y0, R.x1 - R.x0, R.y1 - R.y0);
            p.hasStamp = Stamp.detect(ctx.getImageData(0, 0, bmp.width, bmp.height));
          }
          bmp.close && bmp.close();
        } catch (e) {
          p.hasStamp = false;
        }
        updateTile(p);
        if (p === current) updateMeta();
        await new Promise((r) => setTimeout(r, 0));
      }
    } finally {
      scanning = false;
    }
  }

  // ---------------- grid ----------------
  function renderGrid() {
    const grid = $('#grid');
    grid.textContent = '';
    for (const p of photos) {
      const t = document.createElement('div');
      t.className = 'tile';
      t.dataset.id = p.id;
      t.innerHTML = '<img alt=""><span class="sel" title="Select"></span><div class="badges"></div><div class="cap"><span class="n"></span><span class="d"></span></div>';
      t.addEventListener('click', (e) => {
        if (e.target.classList.contains('sel') || e.ctrlKey || e.metaKey) { p.selected = !p.selected; updateTile(p); updateButtons(); }
        else if (e.shiftKey && current) {
          const a = photos.indexOf(current), b = photos.indexOf(p);
          for (let i = Math.min(a, b); i <= Math.max(a, b); i++) { photos[i].selected = true; updateTile(photos[i]); }
          updateButtons();
        } else setCurrent(p);
      });
      grid.appendChild(t);
      updateTile(p);
    }
    $('#dropHint').hidden = photos.length > 0;
  }

  function updateTile(p) {
    const t = document.querySelector(`.tile[data-id="${p.id}"]`);
    if (!t) return;
    const img = t.querySelector('img');
    if (p.thumbUrl && img.getAttribute('src') !== p.thumbUrl) img.src = p.thumbUrl;
    img.className = rotOf(p) ? 'r' + rotOf(p) : '';
    t.classList.toggle('selected', p.selected);
    t.classList.toggle('current', p === current);
    t.querySelector('.n').textContent = p.name.replace(/\.jpe?g$/i, '');
    t.querySelector('.d').textContent = fmtDate(newDate(p)).slice(0, 10);
    const badges = [];
    if (p.hasStamp) badges.push(['stamp', 'Has a camera date stamp']);
    if (rotOf(p)) badges.push([rotOf(p) + '°', 'Rotated']);
    if (p.dateOverride != null || p.stampPos) badges.push(['own', 'Has its own date or stamp position']);
    if (hasEyes(p)) badges.push(['eyes', 'Red eyes fixed']);
    const b = t.querySelector('.badges');
    const html = badges.map(([txt, title]) => `<span class="badge" title="${title}">${txt}</span>`).join('');
    if (b.innerHTML !== html) b.innerHTML = html;
  }

  function updateButtons() {
    const n = photos.filter((p) => p.selected).length;
    $('#libCount').textContent = photos.length ? `${photos.length} photo${photos.length > 1 ? 's' : ''}` : 'No photos';
    $('#libSel').textContent = n ? `${n} selected` : '';
    $('#saveSel').textContent = n ? `Save selected (${n})` : 'Save selected';
    $('#saveSel').disabled = !n;
    $('#saveOne').disabled = !current;
    for (const id of ['#selAll', '#selNone', '#clearAll']) $(id).disabled = !photos.length;
    for (const id of ['#rotL', '#rotR', '#oneDate']) $(id).disabled = !current;
  }

  function setCurrent(p) {
    const prev = current;
    current = p;
    if (prev) updateTile(prev);
    if (p) updateTile(p);
    if (S.date.mode === 'set' && p) {
      // keep the offset that was set up, but show the value for the new photo
      $('#setDate').value = toLocalInput(newDate(p));
    }
    syncPhotoUi();
    syncZoomUi();
    updateButtons();
    updateMeta();
    schedulePreview();
    autoScan(p);
  }

  // with "fix on every photo" on, a photo is looked at the first time it is shown or saved
  let finderError = null;
  async function autoScan(p) {
    if (!p || !S.redeye.auto || p.eyesScanned || p.scanPromise) return p && p.scanPromise;
    p.scanPromise = scanPhoto(p).catch((e) => { finderError = e; console.error(e); })
      .finally(() => { p.scanPromise = null; if (p === current) syncRedEyeUi(); });
    return p.scanPromise;
  }

  // ---------------- red eye ----------------
  const hasEyes = (p) => !!(p && p.eyes && p.eyes.length);
  const eyeOpts = () => ({ pupil: S.redeye.pupil / 100, darken: S.redeye.darken / 100, catchlight: S.redeye.catchlight });

  // fix the photo's red eyes on a context holding its whole camera frame at w x h
  function fixEyes(ctx, p, w, h) {
    const o = eyeOpts();
    for (const e of p.eyes) {
      const x = e.x * w, y = e.y * h, r = e.r * w;
      if (r < 0.75) continue;   // too small to see at this size
      const R = Math.ceil(r * 1.2 + 3);
      const x0 = Math.max(0, Math.floor(x - R)), y0 = Math.max(0, Math.floor(y - R));
      const x1 = Math.min(w, Math.ceil(x + R)), y1 = Math.min(h, Math.ceil(y + R));
      if (x1 - x0 < 2 || y1 - y0 < 2) continue;
      const img = ctx.getImageData(x0, y0, x1 - x0, y1 - y0);
      if (RedEye.fix(img, { x: x - x0, y: y - y0, r, kind: e.kind }, o)) ctx.putImageData(img, x0, y0);
    }
  }

  // pixels of the original photo around a point, at full resolution (for checks and clicks)
  function patchAt(bmp, x, y, R) {
    const x0 = Math.max(0, Math.floor(x - R)), y0 = Math.max(0, Math.floor(y - R));
    const pw = Math.max(1, Math.min(bmp.width, Math.ceil(x + R)) - x0), ph = Math.max(1, Math.min(bmp.height, Math.ceil(y + R)) - y0);
    const c = document.createElement('canvas');
    c.width = pw; c.height = ph;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, x0, y0, pw, ph, 0, 0, pw, ph);
    return { img: ctx.getImageData(0, 0, pw, ph), x0, y0 };
  }

  // Look for red eyes on photo p with the face finder; keeps only eyes with a red pupil in them.
  // Faces are looked for the way the photo is shown (its rotation), then sideways if none were found.
  let eyeScans = 0;
  async function scanPhoto(p) {
    eyeScans++;
    syncRedEyeUi();
    let bmp = null;
    try {
      bmp = await createImageBitmap(p.file);
      const W = bmp.width, H = bmp.height, k = Math.min(1, 2048 / Math.max(W, H));
      const c = document.createElement('canvas');
      c.width = Math.round(W * k); c.height = Math.round(H * k);
      const cctx = c.getContext('2d');
      cctx.imageSmoothingQuality = 'high';
      cctx.drawImage(bmp, 0, 0, c.width, c.height);
      const rot0 = rotOf(p);
      let found = [];
      for (const rot of [rot0, (rot0 + 90) % 360, (rot0 + 270) % 360]) {
        const rc = rotateCanvas(c, rot);
        const eyes = await EyeFinder.find(rc);
        // back to fractions of the unrotated frame
        found = eyes.map((e) => {
          const [u, v] = unrotFrac(e.x / rc.width, e.y / rc.height, rot);
          return { x: u, y: v, r: e.r / k / W };
        });
        if (found.length) break;
      }
      const eyes = [];
      for (const e of found) {
        const x = e.x * W, y = e.y * H, r = e.r * W;
        if (r < 2.5) continue;   // an iris this small has no pupil to see, let alone fix
        const { img, x0, y0 } = patchAt(bmp, x, y, r * 1.3 + 4);
        if (RedEye.check(img, { x: x - x0, y: y - y0, r }, 'red')) eyes.push({ ...e, kind: 'red', auto: true });
      }
      // hand-made fixes stay
      p.eyes = (p.eyes || []).filter((e) => !e.auto).concat(eyes);
      p.eyesScanned = true;
      return eyes.length;
    } finally {
      if (bmp && bmp.close) bmp.close();
      eyeScans--;
      if (p === current) { syncRedEyeUi(); schedulePreview(0); }
      updateTile(p);
    }
  }

  // ---------------- pipeline ----------------
  // The decoded photo being shown. The promise is cached, so calls made while it is still decoding share
  // one bitmap (two decodes would close the first one while a preview is still drawing it).
  let bitmapCache = null;   // {id, promise}
  function bitmapFor(p) {
    if (bitmapCache && bitmapCache.id === p.id) return bitmapCache.promise;
    const prev = bitmapCache;
    const promise = createImageBitmap(p.file).then((bmp) => {
      p.w = bmp.width; p.h = bmp.height;
      if (prev) prev.promise.then((b) => b.close && b.close(), () => {});
      return bmp;
    });
    bitmapCache = { id: p.id, promise };
    promise.catch(() => { if (bitmapCache && bitmapCache.promise === promise) bitmapCache = null; });
    return promise;
  }

  function needsPixelsFor(p, w, h) {
    return S.stamp.action !== 'keep' || !Adjust.isNeutral(S.adjust) || rotOf(p) !== 0 || hasEyes(p) ||
      S.out.crop !== 'none' || (S.out.size !== 'orig' && outputScale(w, h) < 1);
  }
  const needsPixels = () => !!current && needsPixelsFor(current, current.w || 4000, current.h || 3000);

  // The slow part (decode, stamp removal, crop, adjustments) only depends on these settings,
  // so the preview keeps its last result and redraws just the stamp while you drag it.
  let baseCache = null;   // {key, canvas, removed}
  function baseKey(p, w, h) {
    return [p.id, w, h, S.stamp.action === 'replace' || S.stamp.action === 'remove', S.out.crop, JSON.stringify(S.adjust),
      hasEyes(p) ? JSON.stringify([p.eyes, S.redeye.pupil, S.redeye.darken, S.redeye.catchlight]) : ''].join('|');
  }

  // Render photo p with current settings. extraScale < 1 renders a smaller preview.
  // Returns {canvas, removed} where removed tells if a stamp was found and taken out.
  function renderBitmap(p, bmp, extraScale, opts = {}) {
    const k = outputScale(bmp.width, bmp.height) * extraScale;
    const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
    const rot = rotOf(p);
    const newCanvas = (cw, ch) => { const c = document.createElement('canvas'); c.width = cw; c.height = ch; return c; };

    let base, removed = false;
    const key = baseKey(p, w, h);
    if (opts.cache && !opts.original && baseCache && baseCache.key === key) {
      ({ canvas: base, removed } = baseCache);
    } else {
      // 1) decode at output size, full camera frame (the old stamp's position is known there)
      let c = newCanvas(w, h);
      let ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bmp, 0, 0, w, h);
      if (opts.original) return { canvas: rotateCanvas(c, rot), removed: false };
      // 1b) red eyes, on the full camera frame where their positions were taken
      if (hasEyes(p)) fixEyes(ctx, p, w, h);
      // 2) take out the old stamp
      if (S.stamp.action === 'replace' || S.stamp.action === 'remove') {
        const img = ctx.getImageData(0, 0, w, h);
        removed = Stamp.remove(img);
        if (removed) ctx.putImageData(img, 0, 0);
      }
      // 3) crop (centred)
      const cr = cropRect(w, h);
      if (cr.w !== w || cr.h !== h) {
        const cc = newCanvas(cr.w, cr.h);
        const cctx = cc.getContext('2d', { willReadFrequently: true });
        cctx.drawImage(c, cr.x, cr.y, cr.w, cr.h, 0, 0, cr.w, cr.h);
        c = cc; ctx = cctx;
      }
      // 4) adjustments
      if (!Adjust.isNeutral(S.adjust)) {
        const img = ctx.getImageData(0, 0, c.width, c.height);
        Adjust.apply(img, S.adjust);
        ctx.putImageData(img, 0, 0);
      }
      base = c;
      if (opts.cache) baseCache = { key, canvas: base, removed };
    }

    // 5) new stamp, on the camera frame (turns with the photo, like the camera's own) or upright after rotating
    const d = newDate(p);
    const stampIt = (S.stamp.action === 'add' || (S.stamp.action === 'replace' && removed)) && d != null;
    const upright = rot && S.stamp.onRotate === 'upright';
    const so = stampOpts(p, w, h);
    let c = base;
    if (stampIt && !upright) {
      if (opts.cache) { c = newCanvas(base.width, base.height); c.getContext('2d').drawImage(base, 0, 0); }   // keep the cached base clean
      Stamp.draw(c.getContext('2d'), c.width, c.height, d, so);
    }
    // 6) rotate
    c = rotateCanvas(c, rot);
    if (stampIt && upright) Stamp.draw(c.getContext('2d'), c.width, c.height, d, so);
    // never hand out the cached canvas itself
    if (c === base && opts.cache) { const cc = newCanvas(c.width, c.height); cc.getContext('2d').drawImage(c, 0, 0); c = cc; }
    return { canvas: c, removed };
  }

  function rotateCanvas(c, rot) {
    if (!rot) return c;
    const w = c.width, h = c.height;
    const r = document.createElement('canvas');
    r.width = rot === 180 ? w : h; r.height = rot === 180 ? h : w;
    const rc = r.getContext('2d', { willReadFrequently: true });
    rc.translate(r.width / 2, r.height / 2);
    rc.rotate((rot * Math.PI) / 180);
    rc.drawImage(c, -w / 2, -h / 2);
    rc.setTransform(1, 0, 0, 1, 0, 0);
    return r;
  }

  // ---------------- zoom (whole-photo view) ----------------
  // Like Photoshop: Ctrl (or Alt) + wheel zooms around the pointer, the wheel scrolls, Space + drag or a plain
  // drag moves around, Ctrl + / Ctrl - zoom in steps, Ctrl+0 fits, Ctrl+1 shows real pixels (100 %).
  let zoom = null;                    // null = fit to the screen; else device pixels per pixel of the saved photo
  let zoomCx = 0.5, zoomCy = 0.5;     // centre of the view, as fractions of the shown picture
  let viewRect = { x: 0, y: 0, w: 1, h: 1 };   // part of the picture the canvas shows now (fractions)
  let fullCache = null;               // the whole picture at full size, so moving around is just a copy
  const ZOOM_MAX = 16, ZOOM_STEPS = [0.125, 0.25, 0.333, 0.5, 0.667, 1, 1.5, 2, 3, 4, 6, 8, 12, 16];

  // size of the shown picture (cropped, rotated, at output size), of the room on screen, and the fit zoom
  function zoomInfo() {
    const p = current;
    if (!p || !p.w) return null;
    // (comparing while zoomed shows the same crop of the original, so the crop always counts here)
    const ks = outputScale(p.w, p.h), c = cropRect(p.w, p.h);
    const [ow, oh] = frameDims(c.w * ks, c.h * ks, rotOf(p));
    const st = $('#stage').getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    const sw = Math.max(1, (st.width - 28) * dpr), sh = Math.max(1, (st.height - 28) * dpr);
    return { ow, oh, sw, sh, fit: Math.min(sw / ow, sh / oh, 1), st, dpr };
  }
  const zoomed = () => zoom != null && view === 'fit';

  // keep the view inside the picture (or centred when the picture is smaller than the screen)
  function clampCentre(info) {
    const vw = Math.min(1, info.sw / zoom / info.ow), vh = Math.min(1, info.sh / zoom / info.oh);
    zoomCx = vw >= 1 ? 0.5 : Math.min(1 - vw / 2, Math.max(vw / 2, zoomCx));
    zoomCy = vh >= 1 ? 0.5 : Math.min(1 - vh / 2, Math.max(vh / 2, zoomCy));
  }

  // zoom to z, keeping the picture point under (clientX, clientY) where it is (the stage centre by default)
  function setZoom(z, clientX, clientY) {
    if (view !== 'fit') $('.seg-btn[data-view=fit]').click();
    const info = zoomInfo();
    if (!info) return;
    const cur = zoom || info.fit;
    z = Math.min(ZOOM_MAX, Math.max(info.fit, z));
    const cx = info.st.left + info.st.width / 2, cy = info.st.top + info.st.height / 2;
    const dx = ((clientX == null ? cx : clientX) - cx) * info.dpr, dy = ((clientY == null ? cy : clientY) - cy) * info.dpr;
    // picture point under the pointer, in output pixels
    const zx0 = zoom ? zoomCx : 0.5, zy0 = zoom ? zoomCy : 0.5;
    const px = zx0 * info.ow + dx / cur, py = zy0 * info.oh + dy / cur;
    if (z <= info.fit * 1.001) {
      zoom = null; zoomCx = zoomCy = 0.5;
    } else {
      zoom = z;
      zoomCx = (px - dx / z) / info.ow; zoomCy = (py - dy / z) / info.oh;
      clampCentre(info);
    }
    syncZoomUi();
    schedulePreview(0);
  }
  function zoomStep(dir, clientX, clientY) {
    const info = zoomInfo();
    if (!info) return;
    const cur = zoom || info.fit;
    const next = dir > 0 ? ZOOM_STEPS.find((v) => v > cur * 1.01) : [...ZOOM_STEPS].reverse().find((v) => v < cur * 0.99);
    setZoom(next == null ? (dir > 0 ? ZOOM_MAX : info.fit) : next, clientX, clientY);
  }
  // move the view by (dx, dy) screen pixels
  function pan(dx, dy) {
    const info = zoomInfo();
    if (!info || !zoom) return;
    zoomCx += (dx * info.dpr) / zoom / info.ow;
    zoomCy += (dy * info.dpr) / zoom / info.oh;
    clampCentre(info);
    schedulePreview(0);
  }

  function syncZoomUi() {
    const b = $('#zoomBtn');
    b.textContent = zoomed() ? Math.round(zoom * 100) + '%' : 'Fit';
    b.disabled = !current;
    $('#preview').classList.toggle('zoomed', zoomed());
  }

  // the whole shown picture at output size (or the original, when comparing), kept while only the view moves.
  // sub: where the shown picture lies in it (the original isn't cropped, so it shows the same crop for the same view)
  function fullPicture(p, bmp) {
    const key = JSON.stringify([p.id, bmp.width, bmp.height, comparing, S.out, S.adjust, S.stamp, S.date, p.stampPos,
      p.rotate, p.dateOverride, p.eyes, S.redeye]);
    if (fullCache && fullCache.key === key) return fullCache;
    const c = renderBitmap(p, bmp, 1, { original: comparing, cache: true }).canvas;
    let sub = { x: 0, y: 0, w: c.width, h: c.height };
    if (comparing) {
      const k = outputScale(bmp.width, bmp.height), w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
      sub = rotRect(cropRect(w, h), w, h, rotOf(p));
    }
    fullCache = { key, canvas: c, sub };
    return fullCache;
  }

  let panning = null, spaceHeld = false;   // panning: last pointer position while dragging the view
  function bindZoom() {
    const stage = $('#stage'), c = $('#preview');
    stage.addEventListener('wheel', (e) => {
      if (!current || !current.w) return;
      if (e.ctrlKey || e.metaKey || e.altKey) {
        // (a trackpad pinch also arrives as Ctrl + wheel)
        e.preventDefault();
        const info = zoomInfo();
        if (!info) return;
        const d = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
        setZoom((zoom || info.fit) * Math.exp(-Math.max(-300, Math.min(300, d)) * 0.0025), e.clientX, e.clientY);
      } else if (zoomed()) {
        e.preventDefault();
        const k = e.deltaMode === 1 ? 33 : 1;
        if (e.shiftKey && !e.deltaX) pan(e.deltaY * k, 0); else pan(e.deltaX * k, e.deltaY * k);
      }
    }, { passive: false });
    // drag to move around: with Space held or the middle button always; a plain drag when nothing else uses it
    // (registered before the stamp and red-eye handlers, so it can take the pointer first)
    c.addEventListener('pointerdown', (e) => {
      if (!zoomed()) return;
      const plain = e.button === 0 && !canMark() && !overStamp(e);
      if (!(spaceHeld || e.button === 1 || plain)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      c.setPointerCapture(e.pointerId);
      panning = { x: e.clientX, y: e.clientY };
      syncStampCursor(e);
    });
    c.addEventListener('pointermove', (e) => {
      if (!panning) return;
      e.stopImmediatePropagation();
      pan(panning.x - e.clientX, panning.y - e.clientY);
      panning = { x: e.clientX, y: e.clientY };
    });
    const end = (e) => { if (!panning) return; e.stopImmediatePropagation(); panning = null; syncStampCursor(e); };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    // double click: fit <-> 100 % at the pointer
    c.addEventListener('dblclick', (e) => {
      if (canMark() || view !== 'fit') return;
      if (zoomed()) setZoom(0); else setZoom(1, e.clientX, e.clientY);
    });
    $('#zoomBtn').addEventListener('click', () => (zoomed() ? setZoom(0) : setZoom(1)));
    // Ctrl/Cmd + / - / 0 / 1, before the browser zooms the page
    document.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || !current) return;
      const k = e.key;
      if (k === '+' || k === '=') zoomStep(1);
      else if (k === '-' || k === '_') zoomStep(-1);
      else if (k === '0') setZoom(0);
      else if (k === '1') setZoom(1);
      else return;
      e.preventDefault();
    });
    // Space: hold it to drag the view (while zoomed in)
    document.addEventListener('keydown', (e) => {
      if (e.key !== ' ' || !zoomed() || (e.target.closest && e.target.closest('input, select, textarea, button'))) return;
      e.preventDefault();
      if (!spaceHeld) { spaceHeld = true; syncStampCursor(); }
    });
    document.addEventListener('keyup', (e) => { if (e.key === ' ' && spaceHeld) { spaceHeld = false; syncStampCursor(); } });
  }

  // ---------------- preview ----------------
  let previewTimer = null, previewToken = 0;
  function schedulePreview(delay = 120) {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(drawPreview, delay);
  }

  async function drawPreview() {
    const canvas = $('#preview');
    $('#stageEmpty').hidden = !!current;
    canvas.hidden = !current;
    if (!current) return;
    const token = ++previewToken;
    $('#busy').hidden = false;
    try {
      const p = current;
      const bmp = await bitmapFor(p);
      if (token !== previewToken) return;
      const stage = $('#stage').getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const rot = rotOf(p);
      let out;
      if (view === 'stamp') {
        // full resolution, then show the stamp area as large as fits (never above 1:1)
        const full = renderBitmap(p, bmp, 1, { original: comparing, cache: true }).canvas;
        const W = full.width, H = full.height;
        const k0 = outputScale(bmp.width, bmp.height);
        const w0 = Math.round(bmp.width * k0), h0 = Math.round(bmp.height * k0);   // uncropped frame
        const cr = comparing ? { x: 0, y: 0, w: w0, h: h0 } : cropRect(w0, h0);
        const d = newDate(p);
        let box;
        if (!comparing && (S.stamp.action === 'add' || (S.stamp.action === 'replace' && p.hasStamp)) && d != null) {
          // frame the new stamp wherever it was drawn, at any size
          const sr = stampRot(p), [bw, bh] = frameDims(W, H, sr);
          const b = Stamp.bounds(bw, bh, d, stampOpts(p, w0, h0)), mb = Math.round(60 * b.s);
          box = rotRect({ x: b.x - mb, y: b.y - mb, w: b.w + 2 * mb, h: b.h + 2 * mb }, bw, bh, sr);
        } else {
          // the old stamp lives on the uncropped camera frame
          const R = Stamp.stampRegion(w0, h0), m = Math.round(60 * R.s);
          box = rotRect({ x: R.x0 - m - cr.x, y: R.y0 - m - cr.y, w: R.x1 - R.x0 + 2 * m, h: R.y1 - R.y0 + 2 * m }, cr.w, cr.h, rot);
        }
        let x = Math.round(box.x), y = Math.round(box.y), cw = Math.round(box.w), ch = Math.round(box.h);
        cw = Math.min(W, cw); ch = Math.min(H, ch);
        x = Math.max(0, Math.min(W - cw, x)); y = Math.max(0, Math.min(H - ch, y));
        const k = Math.min(1, ((stage.width - 28) * dpr) / cw, ((stage.height - 28) * dpr) / ch);
        out = document.createElement('canvas');
        out.width = Math.round(cw * k); out.height = Math.round(ch * k);
        const octx = out.getContext('2d');
        octx.imageSmoothingQuality = 'high';
        octx.drawImage(full, x, y, cw, ch, 0, 0, out.width, out.height);
        canvas.style.width = out.width / dpr + 'px';
        canvas.style.height = out.height / dpr + 'px';
      } else if (zoomed()) {
        // zoomed in: the part of the full-size picture around the view centre, at the zoom level
        const info = zoomInfo();
        if (!info || zoom <= info.fit * 1.001) { zoom = null; syncZoomUi(); return drawPreview(); }
        if (!fullCache) await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));   // let the spinner show
        if (token !== previewToken) return;
        clampCentre(info);
        const { canvas: full, sub } = fullPicture(p, bmp);
        const vw = Math.min(sub.w, info.sw / zoom), vh = Math.min(sub.h, info.sh / zoom);
        const x0 = Math.min(sub.w - vw, Math.max(0, zoomCx * sub.w - vw / 2)), y0 = Math.min(sub.h - vh, Math.max(0, zoomCy * sub.h - vh / 2));
        out = document.createElement('canvas');
        out.width = Math.max(1, Math.round(vw * zoom)); out.height = Math.max(1, Math.round(vh * zoom));
        const octx = out.getContext('2d');
        // real pixels from 200 % on, like Photoshop; smooth below
        octx.imageSmoothingEnabled = zoom < 2;
        octx.imageSmoothingQuality = 'high';
        octx.drawImage(full, sub.x + x0, sub.y + y0, vw, vh, 0, 0, out.width, out.height);
        viewRect = { x: x0 / sub.w, y: y0 / sub.h, w: vw / sub.w, h: vh / sub.h };
        canvas.style.width = out.width / dpr + 'px';
        canvas.style.height = out.height / dpr + 'px';
      } else {
        // fit = scale from the full-size photo to the screen; output is cropped and rotated
        viewRect = { x: 0, y: 0, w: 1, h: 1 };
        const ks = outputScale(bmp.width, bmp.height);
        const c = comparing ? { w: bmp.width, h: bmp.height } : cropRect(bmp.width, bmp.height);
        const [ow, oh] = frameDims(c.w * ks, c.h * ks, rot);
        const fit = Math.min((stage.width - 28) * dpr / ow, (stage.height - 28) * dpr / oh, 1) * ks;
        const k = Math.min(1, fit / outputScale(bmp.width, bmp.height));
        out = renderBitmap(p, bmp, k, { original: comparing, cache: true }).canvas;
        canvas.style.width = ''; canvas.style.height = '';
        if (k < 1) fullCache = null;   // a full-size picture is only kept while zoomed in
      }
      if (token !== previewToken) return;
      canvas.width = out.width; canvas.height = out.height;
      canvas.getContext('2d').drawImage(out, 0, 0);
      drawEyeMarks(canvas);
      updateMeta();
    } catch (e) {
      console.error(e);
    } finally {
      if (token === previewToken) $('#busy').hidden = true;
    }
  }

  function updateMeta() {
    const p = current;
    if (!p) { $('#meta').textContent = ''; return; }
    const d0 = p.date, d1 = newDate(p);
    const src = p.dateSrc === 'exif' ? '' : ' <span title="No EXIF date: using the file date">(file date)</span>';
    let html = `<b>${esc(p.name)}</b>${p.w ? ` · ${p.w}×${p.h}` : ''} · ${fmtDate(d0, true)}${src}`;
    if (d1 !== d0) html += ` → <span class="new">${fmtDate(d1, true)}</span>`;
    $('#meta').innerHTML = html;
    // contextual hints
    const st = $('#stHint');
    st.classList.remove('warn');
    if ((S.stamp.action === 'replace' || S.stamp.action === 'remove') && p.hasStamp === false) {
      st.textContent = 'No camera stamp found on this photo, so there is nothing to replace or remove.';
      st.classList.add('warn');
    } else if (S.stamp.action === 'add' && p.hasStamp) {
      st.textContent = 'This photo already has a stamp. Use “Replace existing stamp” to avoid two dates.';
      st.classList.add('warn');
    } else if (S.stamp.action === 'add') {
      st.textContent = 'Drag the stamp on the photo (whole-photo view) to move it. Pick a position above to go back to a preset spot.';
    } else {
      st.textContent = 'Uses the camera’s own digits, taken from real ES70 photos. Removing a stamp rebuilds the background from its surroundings: it looks best on plain areas.';
    }
    const dateOnly = S.date.mode !== 'keep' || photos.some((x) => x.dateOverride != null);
    $('#outHint').textContent = !needsPixels() && dateOnly
      ? 'Only the date changes: photos are saved losslessly (image data untouched).'
      : needsPixels() ? 'Photos are re-encoded as JPEG. EXIF data (with the new date) is kept.' : '';
    if (S.date.mode === 'set') {
      const ref = photos.find((x) => x.id === S.date.refId);
      $('#setHint').textContent = ref ? `Offset ${fmtDelta(delta())} (from ${ref.name}), applied to all selected photos.` : '';
    }
  }

  // controls that show the current photo's own settings
  function syncPhotoUi() {
    const p = current;
    $('#rotOut').textContent = rotOf(p) + '°';
    if (document.activeElement !== $('#oneDate')) $('#oneDate').value = p ? toLocalInput(newDate(p)) : '';
    $('#oneClear').hidden = !(p && p.dateOverride != null);
    $('#posClear').hidden = !(p && p.stampPos);
    $('#stRotWrap').hidden = !photos.some((x) => rotOf(x));   // only matters once a photo is rotated
    syncRedEyeUi();
  }

  // ---------------- export ----------------
  function canvasBytes(canvas, q) {
    return new Promise((res, rej) => canvas.toBlob((b) => (b ? b.arrayBuffer().then((a) => res(new Uint8Array(a))) : rej(new Error('encode failed'))), 'image/jpeg', q));
  }

  function outName(p) {
    if (S.out.name === 'suffix') return p.name.replace(/(\.[^.]+)$/, '_edit$1');
    return p.name;
  }

  async function processForExport(p) {
    if (S.redeye.auto && !p.eyesScanned) await autoScan(p);
    const bytes = new Uint8Array(await p.file.arrayBuffer());
    const info = Exif.read(bytes);
    const d = newDate(p);
    const dateChanged = d !== p.date || (info.date == null && (S.date.mode !== 'keep' || p.dateOverride != null));
    const bmp = await createImageBitmap(p.file);
    try {
      if (!needsPixelsFor(p, bmp.width, bmp.height)) {
        return { data: dateChanged ? Exif.rewriteDatesOnly(bytes, info, d) : bytes, date: d, lossless: true };
      }
      const { canvas } = renderBitmap(p, bmp, 1);
      const jpeg = await canvasBytes(canvas, S.out.quality / 100);
      const scaled = (L, q) => {
        const c = document.createElement('canvas');
        const k = L / Math.max(canvas.width, canvas.height);
        c.width = Math.round(canvas.width * k); c.height = Math.round(canvas.height * k);
        const ctx = c.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(canvas, 0, 0, c.width, c.height);
        return canvasBytes(c, q);
      };
      // fresh 160x120-ish EXIF thumbnail so viewers don't show the old picture; it must fit in the 64 KB EXIF block
      let thumb = null;
      const room = Exif.thumbRoom(info);
      for (const q of [0.85, 0.7, 0.5, 0.3]) {
        if (!room) break;
        const t = await scaled(160, q);
        if (t.length <= room) { thumb = t; break; }
      }
      // 640x480 playback preview, so the camera can browse the edited photo quickly
      const screennail = info.mpf ? await scaled(640, 0.9) : null;
      const data = Exif.transplant(jpeg, bytes, info, {
        date: dateChanged || info.date == null ? d : null, width: canvas.width, height: canvas.height, resetOrientation: true, thumb, screennail,
      });
      return { data, date: d, lossless: false };
    } finally {
      bmp.close && bmp.close();
    }
  }

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  }

  function progress(show, text, frac) {
    $('#progress').hidden = !show;
    if (text != null) $('#progText').textContent = text;
    if (frac != null) $('#progBar').style.width = Math.round(frac * 100) + '%';
  }

  const zipDate = (t) => { const d = new Date(t); return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()); };

  async function saveOne() {
    if (!current) return;
    progress(true, `Processing ${current.name}…`, 0.3);
    try {
      const r = await processForExport(current);
      download(new Blob([r.data], { type: 'image/jpeg' }), outName(current));
    } catch (e) {
      alert('Could not process this photo: ' + e.message);
    } finally {
      progress(false);
    }
  }

  // ZIPs are built in memory, so big batches are split into parts to keep the tab from running out of it
  const ZIP_PART_BYTES = 400 * 1024 * 1024;

  async function saveSelected() {
    const list = photos.filter((p) => p.selected);
    if (!list.length) return;
    cancelled = false;
    const toDir = $('#useDir').checked && window.showDirectoryPicker;
    let dirHandle = null;
    if (toDir) {
      try { dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' }); } catch (e) { return; }
    }
    // photos from different folders can share a name (100PHOTO/SAM_0001.JPG, 101PHOTO/SAM_0001.JPG)
    const used = new Set();
    const uniqueName = (n) => {
      let name = n, i = 2;
      while (used.has(name.toLowerCase())) name = n.replace(/(\.[^.]+)$/, `_${i++}$1`);
      used.add(name.toLowerCase());
      return name;
    };
    const stamp = new Date().toISOString().slice(0, 10);
    let zip = toDir ? null : new JSZip(), zipBytes = 0, part = 0;
    const flush = async (last) => {
      if (!zip || !zipBytes) return;
      part++;
      progress(true, `Packing ZIP${part > 1 || !last ? ` (part ${part})` : ''}…`, null);
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
      download(blob, part > 1 || !last ? `es70-photos-${stamp}-part${part}.zip` : `es70-photos-${stamp}.zip`);
      zip = new JSZip(); zipBytes = 0;
    };
    const failed = [];
    let done = 0;
    for (const p of list) {
      if (cancelled) break;
      progress(true, `Processing ${p.name} (${done + 1}/${list.length})…`, done / list.length);
      try {
        const r = await processForExport(p);
        const name = uniqueName(outName(p));
        if (toDir) {
          const fh = await dirHandle.getFileHandle(name, { create: true });
          const w = await fh.createWritable();
          await w.write(r.data);
          await w.close();
        } else {
          if (zipBytes && zipBytes + r.data.length > ZIP_PART_BYTES) await flush(false);
          zip.file(name, r.data, { date: r.date != null ? zipDate(r.date) : new Date(), binary: true });
          zipBytes += r.data.length;
        }
      } catch (e) {
        failed.push(p.name);
      }
      done++;
    }
    if (!toDir && !cancelled) { progress(true, null, 1); await flush(part === 0); }
    progress(false);
    if (failed.length) alert(`These photos could not be processed:\n${failed.join('\n')}`);
  }

  // ---------------- drag the new stamp on the whole-photo view ----------------
  const canDragStamp = () => !marking && S.stamp.action === 'add' && view === 'fit' && !comparing && current && newDate(current) != null;

  // pointer position in pixels of the frame the stamp is drawn on (the camera frame when it turns with the photo)
  function canvasPoint(e) {
    const c = $('#preview'), sr = stampRot(current);
    const [u, v] = unrotFrac(...picPoint(e), sr);
    const [W, H] = frameDims(c.width / viewRect.w, c.height / viewRect.h, sr);
    return { x: u * W, y: v * H, W, H };
  }
  // pointer -> fractions of the shown picture (the canvas may show only part of it when zoomed in)
  function picPoint(e) {
    const r = $('#preview').getBoundingClientRect();
    return [viewRect.x + ((e.clientX - r.left) / r.width) * viewRect.w, viewRect.y + ((e.clientY - r.top) / r.height) * viewRect.h];
  }
  function stampBox(W, H) {
    const p = current;
    const b = Stamp.bounds(W, H, newDate(p), stampOpts(p, p.w || 4000, p.h || 3000)), m = Math.max(6, 20 * b.s);
    return { x0: b.x - m, y0: b.y - m, x1: b.x + b.w + m, y1: b.y + b.h + m, cx: b.x + b.w / 2, cy: b.y + b.h / 2 };
  }
  function overStamp(e) {
    if (!canDragStamp()) return null;
    const p = canvasPoint(e), b = stampBox(p.W, p.H);
    return p.x >= b.x0 && p.x <= b.x1 && p.y >= b.y0 && p.y <= b.y1 ? { p, b } : null;
  }
  function syncStampCursor(e) {
    $('#preview').style.cursor = drag || panning ? 'grabbing' : e && overStamp(e) ? 'grab'
      : zoomed() && (spaceHeld || !marking) ? 'grab' : '';
  }
  function setStampPos(cx, cy) {
    if (S.stamp.dragOne) current.stampPos = { cx, cy };
    else { S.stamp.cx = cx; S.stamp.cy = cy; current.stampPos = null; }
  }

  let drag = null;   // {dx, dy}: grab point relative to the stamp centre, in fractions
  function bindStampDrag() {
    const c = $('#preview');
    c.addEventListener('pointerdown', (e) => {
      const hit = overStamp(e);
      if (!hit) return;
      e.preventDefault();
      c.setPointerCapture(e.pointerId);
      const { p, b } = hit;
      drag = { dx: (p.x - b.cx) / p.W, dy: (p.y - b.cy) / p.H };
      // start from wherever the stamp is now (camera spot or a corner)
      setStampPos(b.cx / p.W, b.cy / p.H);
      if (!S.stamp.dragOne && S.stamp.position !== 'custom') { S.stamp.position = 'custom'; syncStampUi(); }
      syncStampCursor(e);
    });
    c.addEventListener('pointermove', (e) => {
      if (!drag) { syncStampCursor(e); return; }
      const p = canvasPoint(e);
      setStampPos(Math.min(1, Math.max(0, p.x / p.W - drag.dx)), Math.min(1, Math.max(0, p.y / p.H - drag.dy)));
      schedulePreview(0);   // cheap: the cached base is reused, only the stamp is redrawn
    });
    const end = (e) => {
      if (!drag) return;
      drag = null;
      syncStampCursor(e);
      updateTile(current);
      syncPhotoUi();
      changed();
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
  }

  // ---------------- red eyes by hand ----------------
  let marking = false, markDrag = null, reMsg = '';

  // point as a fraction (u,v) of the unrotated frame -> fraction (a,b) of the picture rotated by rot
  function rotFrac(u, v, rot) {
    if (rot === 90) return [1 - v, u];
    if (rot === 180) return [1 - u, 1 - v];
    if (rot === 270) return [v, 1 - u];
    return [u, v];
  }
  // pointer on the whole-photo preview -> fractions of the uncropped camera frame, and frame px per CSS px
  function previewToFrame(e) {
    const c = $('#preview'), b = c.getBoundingClientRect(), p = current, rot = rotOf(p);
    const W = p.w, H = p.h, cr = cropRect(W, H);
    const [u, v] = unrotFrac(...picPoint(e), rot);
    const shownW = rot === 90 || rot === 270 ? cr.h : cr.w;
    return { x: (cr.x + u * cr.w) / W, y: (cr.y + v * cr.h) / H, k: (shownW * viewRect.w) / b.width };
  }
  // fractions of the camera frame -> pixels of the preview canvas, and canvas px per frame px
  function frameToPreview(fx, fy) {
    const c = $('#preview'), p = current, rot = rotOf(p);
    const W = p.w, H = p.h, cr = cropRect(W, H);
    const [a, b] = rotFrac((fx * W - cr.x) / cr.w, (fy * H - cr.y) / cr.h, rot);
    const shownW = rot === 90 || rot === 270 ? cr.h : cr.w;
    return { x: ((a - viewRect.x) / viewRect.w) * c.width, y: ((b - viewRect.y) / viewRect.h) * c.height, k: c.width / (shownW * viewRect.w) };
  }
  const canMark = () => marking && view === 'fit' && !comparing && current && current.w;

  // circles on the preview for the fixed eyes (and the one being drawn)
  function drawEyeMarks(canvas) {
    if (!canMark()) return;
    const ctx = canvas.getContext('2d'), dpr = window.devicePixelRatio || 1;
    const circle = (fx, fy, fr, dash) => {
      const q = frameToPreview(fx, fy), r = Math.max(4 * dpr, fr * current.w * q.k * 1.15);
      ctx.save();
      ctx.lineWidth = 1.5 * dpr;
      ctx.setLineDash(dash ? [4 * dpr, 3 * dpr] : []);
      ctx.strokeStyle = 'rgba(0,0,0,.6)';
      ctx.beginPath(); ctx.arc(q.x, q.y, r + dpr, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = '#ffff53';
      ctx.beginPath(); ctx.arc(q.x, q.y, r, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    };
    for (const e of current.eyes || []) circle(e.x, e.y, e.r, false);
    if (markDrag && markDrag.r) circle(markDrag.x, markDrag.y, markDrag.r, true);
  }

  function setMarking(on) {
    marking = !!on && !!current;
    markDrag = null; reMsg = '';
    $('#preview').classList.toggle('marking', marking);
    if (marking && view !== 'fit') $('.seg-btn[data-view=fit]').click();
    syncRedEyeUi();
    schedulePreview(0);
  }

  // a click: undo the eye under it, or find the pupil near it. A drag: a circle around the eye.
  async function markAt(pt, dragR) {
    const p = current, W = p.w, H = p.h;
    reMsg = '';
    if (!dragR) {
      const hit = (p.eyes || []).findIndex((e) => Math.hypot((e.x - pt.x) * W, (e.y - pt.y) * H) <= Math.max(e.r * W * 1.2, 8 * pt.k));
      if (hit >= 0) {
        p.eyes.splice(hit, 1);
        if (!p.eyes.length) p.eyes = [];
        return true;
      }
    }
    const bmp = await bitmapFor(p);
    const x = pt.x * W, y = pt.y * H;
    // a click may land a little off the pupil: look within about 22 screen pixels of it
    const R = dragR ? dragR * W * 1.2 + 4 : Math.max(8, 22 * pt.k);
    const { img, x0, y0 } = patchAt(bmp, x, y, R + 4);
    let eye;
    if (dragR) {
      const found = RedEye.check(img, { x: x - x0, y: y - y0, r: dragR * W }, 'auto');
      eye = found && { x: pt.x, y: pt.y, r: dragR, kind: found.kind };
    } else {
      const l = RedEye.locate(img, x - x0, y - y0, R, 'auto');
      eye = l && { x: (x0 + l.x) / W, y: (y0 + l.y) / H, r: l.r / W, kind: l.kind };
    }
    if (!eye) {
      reMsg = dragR ? 'No red or glowing pupil inside that circle.' : 'No red or glowing pupil there. Click its centre, or drag a circle around the eye.';
      return false;
    }
    p.eyes = (p.eyes || []).concat([eye]);
    return true;
  }

  function bindEyeMarking() {
    const c = $('#preview');
    c.addEventListener('pointerdown', (e) => {
      if (!canMark() || e.button !== 0) return;
      e.preventDefault();
      c.setPointerCapture(e.pointerId);
      const pt = previewToFrame(e);
      markDrag = { ...pt, sx: e.clientX, sy: e.clientY, r: 0 };
    });
    c.addEventListener('pointermove', (e) => {
      if (!markDrag) return;
      const d = Math.hypot(e.clientX - markDrag.sx, e.clientY - markDrag.sy);
      markDrag.r = d > 4 ? (d * markDrag.k) / current.w : 0;
      schedulePreview(0);
    });
    const end = async (e) => {
      if (!markDrag) return;
      const m = markDrag;
      markDrag = null;
      if (e.type === 'pointercancel') { schedulePreview(0); return; }
      const p = current;
      await markAt(m, m.r);
      if (p !== current) return;
      updateTile(p);
      syncRedEyeUi();
      changed();
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
  }

  // find red eyes on this photo, or on every selected photo when this one is part of the selection
  async function findRedEyes() {
    if (!current) return;
    const targets = current.selected ? photos.filter((p) => p.selected) : [current];
    finderError = null; reMsg = '';
    cancelled = false;
    const many = targets.length > 1;
    let fixed = 0;
    try {
      for (let i = 0; i < targets.length && !cancelled; i++) {
        if (many) progress(true, `Looking for red eyes on ${targets[i].name} (${i + 1}/${targets.length})…`, i / targets.length);
        fixed += await scanPhoto(targets[i]);
      }
      if (many) reMsg = `Fixed ${fixed} red eye${fixed === 1 ? '' : 's'} on ${targets.length} photos.`;
    } catch (e) {
      finderError = e;
      console.error(e);
    } finally {
      if (many) progress(false);
      syncRedEyeUi();
      changed();
    }
  }

  function syncRedEyeUi() {
    const p = current, n = p && p.eyes ? p.eyes.length : 0;
    $('#reAuto').checked = !!S.redeye.auto;
    $('#reSize').value = S.redeye.pupil; $('#reSizeOut').textContent = S.redeye.pupil + '%';
    $('#reDark').value = S.redeye.darken; $('#reDarkOut').textContent = S.redeye.darken + '%';
    $('#reCatch').checked = !!S.redeye.catchlight;
    $('#reFind').disabled = !p || eyeScans > 0;
    $('#reMark').disabled = !p;
    $('#reMark').setAttribute('aria-pressed', String(marking));
    $('#reClear').hidden = !n;
    const h = $('#reHint');
    h.classList.toggle('warn', !!finderError || /^No /.test(reMsg));
    h.textContent = finderError ? `The face finder could not start (${finderError.message || finderError}). You can still fix eyes by hand.`
      : eyeScans && !EyeFinder.ready ? 'Loading the face finder (about 18 MB, only the first time)…'
      : eyeScans ? 'Looking for faces…'
      : reMsg ? reMsg
      : marking ? 'Click a red or glowing pupil to fix it, or drag a circle around the eye. Click a fixed eye to undo it. Esc when done.'
      : n ? `${n} eye${n === 1 ? '' : 's'} fixed on this photo.`
      : p && p.eyesScanned ? 'No red eyes found on this photo. Use “Fix by hand” for any the finder missed (or for pets).'
      : 'Finds the faces on a photo and rebuilds red pupils. Pets’ glowing eyes can be fixed by hand. Everything runs on this computer.';
  }

  // ---------------- controls ----------------
  // rotate the current photo, or every selected photo when the current one is part of the selection
  function rotate(by) {
    if (!current) return;
    const targets = current.selected ? photos.filter((p) => p.selected) : [current];
    for (const p of targets) { p.rotate = (rotOf(p) + by + 360) % 360; updateTile(p); }
    syncPhotoUi();
    changed();
  }

  const stMap = { '#stAction': 'action', '#stFormat': 'format', '#stContent': 'content', '#stClock': 'clock', '#stPos': 'position', '#stRot': 'onRotate' };

  function bindControls() {
    // date
    $$('input[name=dateMode]').forEach((r) => r.addEventListener('change', () => {
      S.date.mode = r.value;
      $('#shiftBox').hidden = S.date.mode !== 'shift';
      $('#setBox').hidden = S.date.mode !== 'set';
      if (S.date.mode === 'set' && current) {
        S.date.refId = current.id;
        S.date.target = current.date;
        $('#setDate').value = toLocalInput(current.date);
      }
      changed();
    }));
    for (const [id, key] of [['#shDays', 'days'], ['#shHours', 'hours'], ['#shMin', 'minutes']]) {
      $(id).addEventListener('input', (e) => { S.date[key] = parseInt(e.target.value, 10) || 0; changed(); });
    }
    $('#setDate').addEventListener('input', (e) => {
      const t = fromLocalInput(e.target.value);
      if (t == null || !current) return;
      S.date.refId = current.id;
      S.date.target = t;
      changed();
    });
    $('#oneDate').addEventListener('change', (e) => {
      const t = fromLocalInput(e.target.value);
      if (t == null || !current) return;
      current.dateOverride = t;
      updateTile(current); syncPhotoUi(); changed();
    });
    $('#oneClear').addEventListener('click', () => {
      if (!current) return;
      current.dateOverride = null;
      updateTile(current); syncPhotoUi(); changed();
    });

    // stamp
    for (const [id, key] of Object.entries(stMap)) {
      $(id).addEventListener('change', (e) => { S.stamp[key] = e.target.value; syncStampUi(); changed(); });
    }
    $('#stSize').addEventListener('input', (e) => { S.stamp.size = +e.target.value; syncStampUi(); changed(); });
    $('#dragOne').addEventListener('change', (e) => { S.stamp.dragOne = e.target.checked; persist(); });
    $('#posClear').addEventListener('click', () => {
      if (!current) return;
      current.stampPos = null;
      updateTile(current); syncPhotoUi(); changed();
    });

    // red eye
    $('#reAuto').addEventListener('change', (e) => { S.redeye.auto = e.target.checked; changed(); autoScan(current); });
    $('#reFind').addEventListener('click', findRedEyes);
    $('#reMark').addEventListener('click', () => setMarking(!marking));
    $('#reClear').addEventListener('click', () => {
      if (!current) return;
      current.eyes = []; current.eyesScanned = true; reMsg = '';
      updateTile(current); changed();
    });
    $('#reSize').addEventListener('input', (e) => { S.redeye.pupil = +e.target.value; changed(); });
    $('#reDark').addEventListener('input', (e) => { S.redeye.darken = +e.target.value; changed(); });
    $('#reCatch').addEventListener('change', (e) => { S.redeye.catchlight = e.target.checked; changed(); });

    // adjustments
    const chips = $('#presets');
    for (const [key, p] of Object.entries(Adjust.PRESETS)) {
      const b = document.createElement('button');
      b.className = 'chip'; b.textContent = p.label; b.dataset.preset = key;
      b.addEventListener('click', () => applyPreset(key));
      chips.appendChild(b);
    }
    $$('[data-adj]').forEach((el) => el.addEventListener(el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input', () => {
      const k = el.dataset.adj;
      S.adjust[k] = el.type === 'checkbox' ? el.checked : el.tagName === 'SELECT' ? el.value : +el.value;
      S.preset = null;
      syncAdjustUi();
      changed();
    }));
    $('#adjReset').addEventListener('click', () => applyPreset('none'));

    // output
    $('#outSize').addEventListener('change', (e) => { S.out.size = e.target.value; changed(); });
    $('#outCrop').addEventListener('change', (e) => { S.out.crop = e.target.value; changed(); });
    $('#outQ').addEventListener('input', (e) => { S.out.quality = +e.target.value; $('#qOut').textContent = S.out.quality; persist(); });
    $('#outName').addEventListener('change', (e) => { S.out.name = e.target.value; persist(); });
    $('#rotL').addEventListener('click', () => rotate(-90));
    $('#rotR').addEventListener('click', () => rotate(90));
    if (window.showDirectoryPicker) $('#dirWrap').hidden = false;
    $('#resetAll').addEventListener('click', resetAll);

    // library
    $('#pickFiles').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
    $('#pickFolder').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
    $('#selAll').addEventListener('click', () => { photos.forEach((p) => { p.selected = true; updateTile(p); }); updateButtons(); });
    $('#selNone').addEventListener('click', () => { photos.forEach((p) => { p.selected = false; updateTile(p); }); updateButtons(); });
    $('#clearAll').addEventListener('click', () => {
      photos.forEach((p) => p.thumbUrl && p.thumbUrl.startsWith('blob:') && URL.revokeObjectURL(p.thumbUrl));
      photos.length = 0; current = null; bitmapCache = null; baseCache = null; fullCache = null;
      renderGrid(); syncPhotoUi(); updateButtons(); updateMeta(); drawPreview();
    });

    // drag & drop (files and folders)
    document.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dragging'); });
    document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
    document.addEventListener('drop', async (e) => {
      e.preventDefault();
      document.body.classList.remove('dragging');
      const items = Array.from(e.dataTransfer.items || []);
      const entries = items.map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
      if (entries.length) addFiles(await filesFromEntries(entries));
      else addFiles(e.dataTransfer.files);
    });

    // viewer
    $$('.seg-btn').forEach((b) => b.addEventListener('click', () => {
      view = b.dataset.view;
      $$('.seg-btn').forEach((x) => x.classList.toggle('on', x === b));
      $('#preview').classList.toggle('pixel', view === 'stamp');
      syncZoomUi();
      syncStampCursor();
      schedulePreview(0);
    }));
    bindZoom();
    bindEyeMarking();
    bindStampDrag();
    const cmp = $('#compare');
    const startCmp = () => { if (!comparing) { comparing = true; schedulePreview(0); } };
    const endCmp = () => { if (comparing) { comparing = false; schedulePreview(0); } };
    cmp.addEventListener('pointerdown', startCmp);
    cmp.addEventListener('pointerup', endCmp);
    cmp.addEventListener('pointerleave', endCmp);
    document.addEventListener('keydown', (e) => {
      if ((e.target.closest && e.target.closest('input, select, textarea')) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'c' || e.key === 'C') startCmp();
      if (!current) return;
      const i = photos.indexOf(current);
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); if (photos[i + 1]) setCurrent(photos[i + 1]); }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); if (photos[i - 1]) setCurrent(photos[i - 1]); }
      if (e.key === ' ' && !zoomed()) { e.preventDefault(); current.selected = !current.selected; updateTile(current); updateButtons(); }
      if (e.key === 'r' || e.key === 'R') { e.preventDefault(); rotate(e.shiftKey ? -90 : 90); }
      if (e.key === 'e' || e.key === 'E') { e.preventDefault(); setMarking(!marking); }
      if (e.key === 'Escape' && marking) setMarking(false);
    });
    document.addEventListener('keyup', (e) => { if (e.key === 'c' || e.key === 'C') endCmp(); });
    window.addEventListener('resize', () => schedulePreview(200));

    // export
    $('#saveOne').addEventListener('click', saveOne);
    $('#saveSel').addEventListener('click', saveSelected);
    $('#progCancel').addEventListener('click', () => { cancelled = true; $('#progText').textContent = 'Cancelling…'; });
  }

  async function filesFromEntries(entries) {
    const out = [];
    async function walk(entry) {
      if (entry.isFile) {
        await new Promise((res) => entry.file((f) => { out.push(f); res(); }, res));
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        let batch;
        do {
          batch = await new Promise((res) => reader.readEntries(res, () => res([])));
          for (const e of batch) await walk(e);
        } while (batch.length);
      }
    }
    for (const e of entries) await walk(e);
    return out;
  }

  function syncStampUi() {
    const a = S.stamp.action;
    const drawing = a === 'add' || a === 'replace';
    $('#stOpts').hidden = !drawing;
    $('#stClock').disabled = S.stamp.content === 'date';
    $('#stPos').disabled = a === 'replace';
    $('#stSize').disabled = a === 'replace';   // 'replace' always redraws the camera's own stamp
    $('#dragWrap').hidden = a !== 'add';
    for (const [id, key] of Object.entries(stMap)) $(id).value = S.stamp[key];
    if (a === 'replace') $('#stPos').value = 'camera';
    $('#stSize').value = a === 'replace' ? 100 : S.stamp.size;
    $('#stSizeOut').textContent = (a === 'replace' ? 100 : S.stamp.size) + '%';
    $('#dragOne').checked = !!S.stamp.dragOne;
  }

  function applyPreset(key) {
    S.preset = key;
    S.adjust = { ...Adjust.DEFAULTS, ...Adjust.PRESETS[key] };
    delete S.adjust.label;
    syncAdjustUi();
    changed();
  }

  function syncAdjustUi() {
    $$('[data-adj]').forEach((el) => {
      const v = S.adjust[el.dataset.adj];
      if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
    });
    const fmt = { exposure: (v) => (v > 0 ? '+' : '') + v.toFixed(1) + ' EV', gamma: (v) => v.toFixed(2), saturation: (v) => Math.round(v * 100) + '%',
      denoise: (v) => ['Off', 'Low', 'Medium', 'High'][v] };
    $$('output[data-for]').forEach((o) => {
      const k = o.dataset.for, v = S.adjust[k];
      o.textContent = fmt[k] ? fmt[k](v) : (v > 0 ? '+' : '') + v;
    });
    $$('.chip').forEach((c) => c.classList.toggle('on', c.dataset.preset === S.preset));
  }

  // every control from S (start-up and reset)
  function syncAllUi() {
    $$('input[name=dateMode]').forEach((r) => { r.checked = r.value === S.date.mode; });
    $('#shiftBox').hidden = S.date.mode !== 'shift';
    $('#setBox').hidden = S.date.mode !== 'set';
    $('#shDays').value = S.date.days; $('#shHours').value = S.date.hours; $('#shMin').value = S.date.minutes;
    $('#outSize').value = S.out.size;
    $('#outCrop').value = S.out.crop;
    $('#outQ').value = S.out.quality; $('#qOut').textContent = S.out.quality;
    $('#outName').value = S.out.name;
    syncStampUi();
    syncAdjustUi();
    syncPhotoUi();
  }

  function resetAll() {
    S = defaults();
    try { localStorage.removeItem(STORE_KEY); } catch (e) { /* ignore */ }
    for (const p of photos) { p.rotate = 0; p.dateOverride = null; p.stampPos = null; p.eyes = undefined; p.eyesScanned = false; }
    marking = false; reMsg = ''; finderError = null;
    $('#preview').classList.remove('marking');
    baseCache = null; fullCache = null;
    syncAllUi();
    changed();
  }

  function changed() {
    persist();
    syncPhotoUi();   // e.g. "only this photo" shows the date the shared setting now gives
    photos.forEach(updateTile);
    updateMeta();
    schedulePreview();
  }

  bindControls();
  syncAllUi();
  updateButtons();
  drawPreview();

  // offline support (the hosted page keeps working without a connection once opened)
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register('sw.js').catch(() => { /* offline mode is optional */ });
  }

  // exposed for automated tests
  window.__es70 = { photos, get S() { return S; }, addFiles, processForExport, setCurrent, applyPreset, renderBitmap, bitmapFor, changed, rotate, resetAll, scanPhoto, setMarking, setZoom,
    get zoom() { return zoom; }, get viewRect() { return viewRect; } };
})();
