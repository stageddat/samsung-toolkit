// Red-eye (and pet "glow eye") correction.
//
// Works on ImageData-like objects ({data, width, height}), so it runs the same in the page and in tests.
// For each eye it:
//   1. scores every pixel around the eye (how red it is, or how bright for glowing pet eyes),
//   2. picks a threshold for that eye only (Otsu), since flash, skin and eye colour change from shot to shot,
//   3. grows the pupil from its centre with two thresholds (hysteresis), fills holes (the catchlight),
//   4. grows or shrinks it (pupil size) and feathers the edge with a signed distance map,
//   5. rebuilds the pupil: red eyes keep the texture of the green and blue channels and are darkened
//      to a neutral black with the catchlight protected; glowing pet eyes are repainted as a dark pupil
//      with a soft gradient, a bit of the original texture and a new catchlight.
(function () {
  'use strict';

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

  // How red a pixel is: red against the stronger of green and blue, 0 for dark pixels (no colour to judge).
  // The retina's red is pure red to magenta (green ≈ blue); brown irises, skin and lips lean to orange
  // (green well above blue), so that hue is turned down: a brown iris must never look like a red pupil.
  // Skin, lips and brown irises stay below ~0.3, flash red eyes go from ~0.45 (dim) to ~0.9.
  function redness(r, g, b) {
    if (r < 40) return 0;
    const m = g > b ? g : b;
    if (r <= m) return 0;
    const orange = g > b ? (g - b) / (r - b) : 0;   // 0 = pure red, 1 = yellow
    return ((r - m) / (r + 1)) * (1 - smooth(0.12, 0.4, orange));
  }
  const luma = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

  // Otsu threshold of values in [0, 1].
  function otsu(vals, n) {
    const bins = 64, h = new Float64Array(bins);
    for (let i = 0; i < n; i++) h[Math.min(bins - 1, (vals[i] * bins) | 0)]++;
    let sum = 0;
    for (let i = 0; i < bins; i++) sum += i * h[i];
    let wB = 0, sB = 0, best = 0, t = 0;
    for (let i = 0; i < bins; i++) {
      wB += h[i];
      if (!wB) continue;
      const wF = n - wB;
      if (!wF) break;
      sB += i * h[i];
      const d = sB / wB - (sum - sB) / wF, v = wB * wF * d * d;
      if (v > best) { best = v; t = i; }
    }
    return (t + 1) / bins;
  }

  // Two-pass chamfer distance to the nearest pixel where `inside` differs (3-4 weights, in pixels).
  function distance(mask, w, h, target) {
    const INF = 1e9, d = new Float32Array(w * h);
    for (let i = 0; i < d.length; i++) d[i] = mask[i] === target ? 0 : INF;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!d[i]) continue;
      let v = d[i];
      if (x > 0) v = Math.min(v, d[i - 1] + 3);
      if (y > 0) {
        v = Math.min(v, d[i - w] + 3);
        if (x > 0) v = Math.min(v, d[i - w - 1] + 4);
        if (x < w - 1) v = Math.min(v, d[i - w + 1] + 4);
      }
      d[i] = v;
    }
    for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (!d[i]) continue;
      let v = d[i];
      if (x < w - 1) v = Math.min(v, d[i + 1] + 3);
      if (y < h - 1) {
        v = Math.min(v, d[i + w] + 3);
        if (x < w - 1) v = Math.min(v, d[i + w + 1] + 4);
        if (x > 0) v = Math.min(v, d[i + w - 1] + 4);
      }
      d[i] = v;
    }
    for (let i = 0; i < d.length; i++) d[i] /= 3;
    return d;
  }

  // Box around a circle, clipped to the picture.
  function box(img, cx, cy, R) {
    const x0 = Math.max(0, Math.floor(cx - R)), y0 = Math.max(0, Math.floor(cy - R));
    const x1 = Math.min(img.width, Math.ceil(cx + R + 1)), y1 = Math.min(img.height, Math.ceil(cy + R + 1));
    return { x0, y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
  }

  // Find the pupil around (cx, cy).
  //   R      search radius: nothing outside it is ever touched
  //   seedR  the pupil must have pixels this close to the centre
  //   kind   'red', 'glow' or 'auto' (red first, then glow)
  // Returns {kind, mask (Uint8Array over the box), score, box, area, x, y, rb} or null.
  function segment(img, cx, cy, R, seedR, kind) {
    const b = box(img, cx, cy, R);
    if (b.w < 2 || b.h < 2) return null;
    const { data, width } = img, n = b.w * b.h;
    const red = new Float32Array(n), lum = new Float32Array(n), inside = new Uint8Array(n);
    const ins = [];
    for (let y = 0; y < b.h; y++) for (let x = 0; x < b.w; x++) {
      const i = y * b.w + x, dx = b.x0 + x + 0.5 - cx, dy = b.y0 + y + 0.5 - cy;
      const p = ((b.y0 + y) * width + b.x0 + x) * 4;
      red[i] = redness(data[p], data[p + 1], data[p + 2]);
      lum[i] = luma(data[p], data[p + 1], data[p + 2]) / 255;
      if (dx * dx + dy * dy <= R * R) { inside[i] = 1; ins.push(i); }
    }
    if (ins.length < 4) return null;

    const tryKind = (k) => {
      const score = k === 'red' ? red : lum;
      const vals = new Float32Array(ins.length);
      for (let j = 0; j < ins.length; j++) vals[j] = score[ins[j]];
      let t = otsu(vals, vals.length);
      // never call skin "red" or a dark iris "glowing", whatever the histogram says
      t = k === 'red' ? clamp(t, 0.36, 0.6) : clamp(t, 0.5, 0.92);
      // seeds: strong pixels near the centre
      const mask = new Uint8Array(n), stack = [], seedVals = [];
      for (const i of ins) {
        const x = i % b.w, y = (i / b.w) | 0, dx = b.x0 + x + 0.5 - cx, dy = b.y0 + y + 0.5 - cy;
        if (dx * dx + dy * dy <= seedR * seedR && score[i] >= t) { mask[i] = 1; stack.push(i); seedVals.push(score[i]); }
      }
      if (!stack.length) return null;
      // the weak threshold follows how strong this pupil is, so a vivid pupil doesn't leak into reddish lids
      seedVals.sort((a, c) => a - c);
      const med = seedVals[seedVals.length >> 1];
      const lo = k === 'red' ? Math.max(0.3, t * 0.75, med * 0.55) : Math.max(0.4, t * 0.82, med * 0.7);
      // grow over weaker pixels connected to them (hysteresis), never leaving the circle
      while (stack.length) {
        const i = stack.pop(), x = i % b.w;
        const nb = [x > 0 ? i - 1 : -1, x < b.w - 1 ? i + 1 : -1, i - b.w, i + b.w];
        for (const j of nb) {
          if (j < 0 || j >= n || mask[j] || !inside[j] || score[j] < lo) continue;
          mask[j] = 1; stack.push(j);
        }
      }
      // fill holes (the catchlight, eyelashes crossing the pupil): whatever the outside can't reach
      const out = new Uint8Array(n);
      for (let x = 0; x < b.w; x++) for (const y of [0, b.h - 1]) { const i = y * b.w + x; if (!mask[i]) out[i] = 1, stack.push(i); }
      for (let y = 0; y < b.h; y++) for (const x of [0, b.w - 1]) { const i = y * b.w + x; if (!mask[i] && !out[i]) out[i] = 1, stack.push(i); }
      while (stack.length) {
        const i = stack.pop(), x = i % b.w;
        const nb = [x > 0 ? i - 1 : -1, x < b.w - 1 ? i + 1 : -1, i - b.w, i + b.w];
        for (const j of nb) { if (j < 0 || j >= n || out[j] || mask[j]) continue; out[j] = 1; stack.push(j); }
      }
      // a pupil is round: keep what lies within a circle around its core, cutting off any leak that crept
      // along lashes or a lid. Red pupils: the core is the strongly red part. Glowing pupils are uneven
      // (a bright centre fading to pink), so there the core is the whole blob and the circle is looser.
      let cn = 0, ccx = 0, ccy = 0;
      for (let i = 0; i < n; i++) {
        if (k === 'red' ? mask[i] && score[i] >= t : !out[i] && inside[i]) { cn++; ccx += i % b.w; ccy += (i / b.w) | 0; }
      }
      if (!cn) return null;
      ccx /= cn; ccy /= cn;
      const rc = Math.sqrt(cn / Math.PI), lim = k === 'red' ? rc * 1.2 + 1 : rc * 1.4 + 1.5;
      if (k === 'red') {
        // the middle of a red pupil is red (or the white catchlight). A reddish-brown iris is a red ring
        // around a black pupil: its middle is dark, so it is not a red eye.
        const cr = Math.max(1, rc * 0.45);
        let tot = 0, hit = 0;
        for (let y = Math.max(0, Math.floor(ccy - cr)); y <= Math.min(b.h - 1, Math.ceil(ccy + cr)); y++) {
          for (let x = Math.max(0, Math.floor(ccx - cr)); x <= Math.min(b.w - 1, Math.ceil(ccx + cr)); x++) {
            if ((x - ccx) ** 2 + (y - ccy) ** 2 > cr * cr) continue;
            const i = y * b.w + x;
            tot++;
            if (score[i] >= lo || lum[i] >= 0.8) hit++;
          }
        }
        if (!tot || hit < tot * 0.6) return null;
      }
      let area = 0, sx = 0, sy = 0, strong = 0;
      for (let i = 0; i < n; i++) {
        if (out[i] || !inside[i]) { mask[i] = 0; continue; }
        const x = i % b.w, y = (i / b.w) | 0;
        if ((x - ccx) ** 2 + (y - ccy) ** 2 > lim * lim) { mask[i] = 0; continue; }
        mask[i] = 1; area++;
        sx += x; sy += y;
        strong += score[i];
      }
      if (area < 3) return null;
      const circle = ins.length;
      // a blob that fills the whole search circle is skin, sclera or a lamp, not a pupil
      if (area > circle * 0.9) return null;
      if (k === 'glow') {
        // a glowing pupil is big and much brighter than its ring; a catchlight alone is tiny
        let ring = 0, rn = 0;
        for (const i of ins) if (!mask[i]) { ring += lum[i]; rn++; }
        if (area < Math.PI * seedR * seedR * 0.25 || !rn || strong / area - ring / rn < 0.22) return null;
      } else if (Math.max(strong / area, med) < 0.4) {
        // (small pupils blend with the iris at their edge, so the core's median counts too)
        return null;
      }
      return { kind: k, mask, score, red, box: b, area, x: b.x0 + sx / area + 0.5, y: b.y0 + sy / area + 0.5, rb: Math.sqrt(area / Math.PI), t, lo, med,
        core: { x: b.x0 + ccx + 0.5, y: b.y0 + ccy + 0.5, r: rc } };
    };

    if (kind === 'red') return tryKind('red');
    if (kind === 'glow') return tryKind('glow');
    const s = tryKind('red'), g = tryKind('glow');
    if (!s || !g) return s || g;
    // a pink or whitish pupil is a glowing (pet) eye that happens to be reddish: repaint it whole
    let L = 0;
    for (let i = 0; i < n; i++) if (s.mask[i]) L += lum[i];
    return L / s.area >= 0.55 || g.area >= s.area * 1.3 ? g : s;
  }

  const DEFAULTS = { pupil: 1, darken: 0.5, catchlight: true };

  // Fix one eye in place. eye = {x, y, r, kind}: centre and radius (about the iris) in pixels of img.
  // Returns what was found ({kind, x, y, rb}) or null when there was nothing to fix.
  function fix(img, eye, opts) {
    const o = { ...DEFAULTS, ...(opts || {}) };
    const R = Math.max(2, eye.r * 1.15);
    const seg = segment(img, eye.x, eye.y, R, Math.max(1.5, eye.r * 0.6), eye.kind || 'auto');
    if (!seg) return null;
    const { mask, box: b, kind, score } = seg;
    const w = b.w, h = b.h, n = w * h;

    // signed distance to the pupil edge: negative inside, positive outside
    const dIn = distance(mask, w, h, 0), dOut = distance(mask, w, h, 1);
    const grow = (o.pupil - 1) * seg.rb * 0.6;          // pupil size: grow or shrink the edge
    const feather = Math.max(0.8, seg.rb * 0.18);
    const reach = seg.rb * 0.35 + 1.5;                  // how far past the edge a halo of the defect is taken out
    const alpha = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const sd = (mask[i] ? -dIn[i] : dOut[i]) - grow;
      let a = clamp(0.5 - sd / feather, 0, 1);
      if (sd > 0) a = Math.max(a, 1 - smooth(reach * 0.5, reach, sd));
      if (kind === 'red') {
        // correct each pixel as much as it is red: the edge blends into the iris by itself, the halo goes
        // and the catchlight (not red) is left alone
        a *= smooth(seg.lo * 0.45, (seg.lo + seg.t) / 2, score[i]);
      } else if (sd > 0 && a > 0) {
        // past the edge only take out what still glows (or its pink halo), never the iris
        a *= Math.max(smooth(seg.lo * 0.7, seg.lo, score[i]), smooth(0.2, 0.4, seg.red[i]));
      }
      // stay inside the search circle, fading out before its border
      const px = b.x0 + (i % w) + 0.5, py = b.y0 + ((i / w) | 0) + 0.5;
      a *= 1 - smooth(R * 0.85, R, Math.hypot(px - eye.x, py - eye.y));
      // and keep the round shape of the pupil: fade out past the circle of its core (grown with the pupil size)
      const rc = seg.core.r * o.pupil, loose = kind === 'red' ? 1.2 : 1.45;
      a *= 1 - smooth(rc + 0.5, rc * loose + 1.5, Math.hypot(px - seg.core.x, py - seg.core.y));
      alpha[i] = a;
    }

    const { data, width } = img;
    if (kind === 'red') {
      for (let i = 0; i < n; i++) {
        const a = alpha[i];
        if (a <= 0) continue;
        const p = ((b.y0 + ((i / w) | 0)) * width + b.x0 + (i % w)) * 4;
        const r = data[p], g = data[p + 1], bl = data[p + 2];
        // green and blue still hold the pupil's real texture; red is the flash bouncing off the retina
        // (plus a little of the red channel's light, so the pupil keeps some depth instead of a flat black)
        const v = (g + bl) / 2 + 0.12 * r;
        const hl = smooth(150, 235, Math.min(r, v * 1.6));   // catchlight: keep it bright
        // only the truly red pupil is darkened; pixels that are just a bit red (lashes and lid over the
        // pupil, the edge) only lose their red cast and keep their own brightness
        const k = 1 - o.darken * 0.7 * (1 - hl) * smooth(seg.lo, seg.med, score[i]);
        const nv = v * k;
        data[p] = r + (nv - r) * a;
        data[p + 1] = g + (nv - g) * a;
        data[p + 2] = bl + (nv - bl) * a;
      }
    } else {
      // pet eye: the retina's reflection hides the pupil entirely, so paint a new one
      let mean = 0;
      for (let i = 0; i < n; i++) if (mask[i]) mean += seg.score[i];
      mean /= seg.area;
      const base = 6 + 40 * (1 - o.darken);              // centre of the new pupil
      const cl = o.catchlight ? { x: seg.x - seg.rb * 0.28, y: seg.y - seg.rb * 0.32, r: Math.max(0.8, seg.rb * 0.2) } : null;
      for (let i = 0; i < n; i++) {
        const a = alpha[i];
        if (a <= 0) continue;
        const x = b.x0 + (i % w) + 0.5, y = b.y0 + ((i / w) | 0) + 0.5;
        const p = (Math.floor(y) * width + Math.floor(x)) * 4;
        const dr = Math.hypot(x - seg.x, y - seg.y) / Math.max(1, seg.rb);
        // a touch lighter towards the edge, and a little of the original texture so it doesn't look flat
        let v = base * (1 + 0.6 * smooth(0.4, 1.1, dr)) + (seg.score[i] - mean) * 40;
        if (cl) {
          const dc = Math.hypot(x - cl.x, y - cl.y) / cl.r;
          v += (240 - v) * (1 - smooth(0.55, 1.15, dc));
        }
        v = clamp(v, 0, 255);
        data[p] += (v - data[p]) * a;
        data[p + 1] += (v - data[p + 1]) * a;
        data[p + 2] += (v * 1.04 - data[p + 2]) * a;
      }
    }
    return { kind, x: seg.x, y: seg.y, rb: seg.rb };
  }

  // A click near a pupil: find it and return an eye {x, y, r, kind} that covers it, or null.
  // maxR is how far from the click a pupil may reach.
  function locate(img, x, y, maxR, kind) {
    const seg = segment(img, x, y, maxR, Math.max(2, maxR * 0.3), kind || 'auto');
    if (!seg) return null;
    return { x: seg.x, y: seg.y, r: seg.rb * 1.45 + 1.5, kind: seg.kind };
  }

  // Check without changing anything: is there a defect in this eye? (used to filter what the face finder returns)
  function check(img, eye, kind) {
    const seg = segment(img, eye.x, eye.y, Math.max(2, eye.r * 1.15), Math.max(1.5, eye.r * 0.6), kind || 'red');
    return seg ? { kind: seg.kind, x: seg.x, y: seg.y, rb: seg.rb } : null;
  }

  window.RedEye = { fix, locate, check, segment, redness, DEFAULTS };
})();
