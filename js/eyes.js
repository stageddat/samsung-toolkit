// Finds eyes in a picture with MediaPipe's face landmarker (vendor/mediapipe, Apache-2.0).
// It runs fully in the page: the model and its WebAssembly engine are files of this app, loaded only the
// first time eyes are looked for, and the picture never leaves the browser.
//
// The landmarker is made for faces that fill a good part of the frame, so a picture is searched whole and
// then in overlapping tiles (half and quarter size) to find the small faces of a group photo too.
(function () {
  'use strict';

  const IRIS = [[468, 469, 470, 471, 472], [473, 474, 475, 476, 477]];   // centre + 4 edge points per eye
  let landmarker = null, loading = null;

  function load() {
    if (landmarker) return Promise.resolve(landmarker);
    if (!loading) {
      loading = (async () => {
        const base = new URL('vendor/mediapipe/', document.baseURI).href;
        const { FilesetResolver, FaceLandmarker } = await import(base + 'vision_bundle.mjs');
        const fileset = await FilesetResolver.forVisionTasks(base + 'wasm');
        landmarker = await FaceLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: base + 'face_landmarker.task', delegate: 'CPU' },
          runningMode: 'IMAGE', numFaces: 10,
          minFaceDetectionConfidence: 0.45, minFacePresenceConfidence: 0.45,
        });
        return landmarker;
      })().catch((e) => { loading = null; throw e; });
    }
    return loading;
  }

  // Eyes in one tile, in pixels of the whole canvas. Faces cut by an inner tile edge are left to the tile
  // that holds them whole.
  function detectTile(lm, src, tx, ty, tw, th, maxSide) {
    const k = Math.min(1, maxSide / Math.max(tw, th));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(tw * k)); c.height = Math.max(1, Math.round(th * k));
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, tx, ty, tw, th, 0, 0, c.width, c.height);
    const res = lm.detect(c);
    const out = [];
    for (const face of res.faceLandmarks || []) {
      if (face.length < 478) continue;
      let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
      for (const p of face) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
      const m = 0.01;
      const cut = (x0 < m && tx > 0) || (y0 < m && ty > 0) || (x1 > 1 - m && tx + tw < src.width) || (y1 > 1 - m && ty + th < src.height);
      if (cut) continue;
      const faceW = (x1 - x0) * tw;
      for (const idx of IRIS) {
        const ctr = face[idx[0]];
        const cx = tx + ctr.x * tw, cy = ty + ctr.y * th;
        let r = 0;
        for (const j of idx.slice(1)) r += Math.hypot(tx + face[j].x * tw - cx, ty + face[j].y * th - cy);
        r /= 4;
        // the iris is about a tenth of the face's width: guard against a degenerate landmark set
        if (!(r > 0.5) || r > faceW * 0.12) r = faceW * 0.055;
        out.push({ x: cx, y: cy, r, faceW, res: faceW * k });
      }
    }
    return out;
  }

  // All eyes in a canvas (or bitmap), as {x, y, r} in its pixels, r about the iris radius.
  async function find(src) {
    const lm = await load();
    const W = src.width, H = src.height, S = Math.min(W, H);
    const eyes = [];
    const add = (list) => {
      for (const e of list) {
        const twin = eyes.find((o) => Math.hypot(o.x - e.x, o.y - e.y) < Math.max(o.r, e.r, 2) * 1.5);
        if (!twin) eyes.push(e);
        else if (e.res > twin.res) Object.assign(twin, e);   // keep the one the model saw at the higher resolution
      }
    };
    add(detectTile(lm, src, 0, 0, W, H, 1024));
    for (const f of [0.5, 0.25]) {
      const T = Math.round(S * f);
      if (T < 160) break;
      const step = Math.round(T / 2);
      const xs = [], ys = [];
      for (let x = 0; ; x += step) { xs.push(Math.min(x, W - T)); if (x + T >= W) break; }
      for (let y = 0; ; y += step) { ys.push(Math.min(y, H - T)); if (y + T >= H) break; }
      for (const y of ys) for (const x of xs) {
        add(detectTile(lm, src, x, y, T, T, 512));
        await new Promise((r) => setTimeout(r));   // keep the page responsive between tiles
      }
    }
    return eyes.map(({ x, y, r }) => ({ x, y, r }));
  }

  window.EyeFinder = { load, find, get ready() { return !!landmarker; } };
})();
