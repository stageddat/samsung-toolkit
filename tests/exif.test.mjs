// EXIF reader/writer tests on a synthetic file shaped like the camera's:
// EXIF (dates, size, thumbnail) + MPF index + Samsung APP15 + image + 640x480 screennail.
// Optional: ES70_SAMPLES=/path/to/DCIM also checks real photos (read-only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = globalThis.window || {};
vm.runInThisContext(readFileSync(join(root, 'js/exif.js'), 'utf8'));
const Exif = window.Exif;

// ---------- builders ----------
const u8 = (...parts) => {
  const arrs = parts.map((p) => (p instanceof Uint8Array ? p : new Uint8Array(p)));
  const out = new Uint8Array(arrs.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
};
const seg = (marker, payload) => u8([0xFF, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xFF], payload);
const ascii = (s) => new TextEncoder().encode(s);
const SOI = [0xFF, 0xD8], EOI = [0xFF, 0xD9];

// minimal image body: DQT + SOF0 + SOS + scan data + EOI (never decoded, only parsed)
function body(fill, n = 400) {
  const scan = new Uint8Array(n).map((_, i) => (fill + i) % 0xF0);
  return u8(seg(0xDB, new Uint8Array(65)), seg(0xC0, new Uint8Array(15)), seg(0xDA, new Uint8Array(10)), scan, EOI);
}

// little-endian TIFF with IFD0 (DateTime, ExifIFD), Exif IFD (DateTimeOriginal, width, height), IFD1 (thumbnail)
function exifTiff(date, w, h, thumb) {
  const t = new Uint8Array(162 + thumb.length), dv = new DataView(t.buffer);
  t.set([0x49, 0x49, 0x2A, 0]); dv.setUint32(4, 8, true);
  const ent = (at, tag, type, count, val) => { dv.setUint16(at, tag, true); dv.setUint16(at + 2, type, true); dv.setUint32(at + 4, count, true); dv.setUint32(at + 8, val, true); };
  dv.setUint16(8, 3, true);
  ent(10, 0x0132, 2, 20, 122); ent(22, 0x8769, 4, 1, 50); ent(34, 0x0112, 3, 1, 1); dv.setUint32(46, 92, true);
  dv.setUint16(50, 3, true);
  ent(52, 0x9003, 2, 20, 142); ent(64, 0xA002, 3, 1, w); ent(76, 0xA003, 3, 1, h); dv.setUint32(88, 0, true);
  dv.setUint16(92, 2, true);
  ent(94, 0x0201, 4, 1, 162); ent(106, 0x0202, 4, 1, thumb.length); dv.setUint32(118, 0, true);
  t.set(ascii(date + '\0'), 122); t.set(ascii(date + '\0'), 142); t.set(thumb, 162);
  return t;
}
const app1 = (tiff) => seg(0xE1, u8(ascii('Exif'), [0, 0], tiff));

// TIFF with a single DateTime tag (the screennail's own little EXIF block)
function dateOnlyTiff(date) {
  const t = new Uint8Array(26 + 20), dv = new DataView(t.buffer);
  t.set([0x49, 0x49, 0x2A, 0]); dv.setUint32(4, 8, true);
  dv.setUint16(8, 1, true);
  dv.setUint16(10, 0x0132, true); dv.setUint16(12, 2, true); dv.setUint32(14, 20, true); dv.setUint32(18, 26, true);
  dv.setUint32(22, 0, true);
  t.set(ascii(date + '\0'), 26);
  return t;
}

// MPF APP2 with two entries; sizes/offsets filled in later
function mpfSeg() {
  const t = new Uint8Array(82), dv = new DataView(t.buffer);
  t.set([0x49, 0x49, 0x2A, 0]); dv.setUint32(4, 8, true);
  dv.setUint16(8, 3, true);
  const ent = (at, tag, type, count, val) => { dv.setUint16(at, tag, true); dv.setUint16(at + 2, type, true); dv.setUint32(at + 4, count, true); dv.setUint32(at + 8, val, true); };
  ent(10, 0xB000, 7, 4, 0x30303130); ent(22, 0xB001, 4, 1, 2); ent(34, 0xB002, 7, 32, 50); dv.setUint32(46, 0, true);
  dv.setUint32(50, 0x20030000, true); dv.setUint32(66, 0x00010001, true);
  return seg(0xE2, u8(ascii('MPF'), [0], t));
}

const OLD = '2026:12:05 19:20:45';
function cameraFile() {
  const thumb = u8(SOI, body(7, 60));
  const a1 = app1(exifTiff(OLD, 4000, 3000, thumb));
  const a2 = mpfSeg();
  const a15 = seg(0xEF, u8(ascii('TEXT'), [0, 0], new Uint8Array(40).fill(0x55)));
  const main = u8(SOI, a1, a2, a15, body(1));
  const sn = u8(SOI, app1(dateOnlyTiff(OLD)), body(3, 200));
  const file = u8(main, sn);
  // patch MPF: image 1 size, image 2 size and offset (from the MPF TIFF header)
  const tiffStart = 2 + a1.length + 8;
  const dv = new DataView(file.buffer);
  dv.setUint32(tiffStart + 50 + 4, main.length, true);
  dv.setUint32(tiffStart + 66 + 4, sn.length, true);
  dv.setUint32(tiffStart + 66 + 8, main.length - tiffStart, true);
  return { file, mainLen: main.length };
}

const naive = (s) => Exif.parseExifDate(s);
const screennailDate = (bytes, info) => {
  const at = info.mpf.tiffStart + info.mpf.entries[1].offset;
  assert.equal(bytes[at], 0xFF); assert.equal(bytes[at + 1], 0xD8);
  return Exif.read(bytes.subarray(at)).dates.DateTime.value;
};

// ---------- tests ----------
test('reads dates, size fields, thumbnail and MPF layout', () => {
  const { file, mainLen } = cameraFile();
  const info = Exif.read(file);
  assert.equal(info.hasExif, true);
  assert.equal(info.date, naive(OLD));
  assert.deepEqual(Object.keys(info.dates).sort(), ['DateTime', 'DateTimeOriginal']);
  assert.ok(info.thumb && info.thumb.len > 0);
  assert.equal(info.mpf.entries.length, 2);
  assert.equal(info.mpf.entries[0].size, mainLen);
  assert.equal(info.appSegs.length, 1);
  assert.equal(screennailDate(file, info), OLD);
});

test('date-only rewrite is lossless and also fixes the screennail', () => {
  const { file } = cameraFile();
  const info = Exif.read(file);
  const NEW = '2026:10:05 19:20:45';
  const out = Exif.rewriteDatesOnly(file, info, naive(NEW));
  assert.equal(out.length, file.length);
  const diff = [];
  for (let i = 0; i < file.length; i++) if (out[i] !== file[i]) diff.push(i);
  // only bytes inside the 19-char date strings change (3 copies), nothing in the image data
  assert.ok(diff.length > 0 && diff.length <= 3 * 19);
  const sos = info.segments.find((s) => s.marker === 0xDA);
  const sn = info.mpf.tiffStart + info.mpf.entries[1].offset;
  assert.ok(diff.every((i) => i < sos.start || (i > sn && i < sn + 80)), 'only header bytes change');
  const info2 = Exif.read(out);
  assert.equal(info2.date, naive(NEW));
  assert.equal(screennailDate(out, info2), NEW);
});

test('a JPEG without EXIF gets a minimal date block', () => {
  const plain = u8(SOI, body(9));
  const out = Exif.rewriteDatesOnly(plain, Exif.read(plain), naive('2020:01:02 03:04:05'));
  assert.equal(Exif.read(out).date, naive('2020:01:02 03:04:05'));
  assert.deepEqual(out.subarray(out.length - 410), plain.subarray(plain.length - 410));
});

test('transplant keeps the camera layout with valid MPF offsets', () => {
  const { file } = cameraFile();
  const info = Exif.read(file);
  const encoded = u8(SOI, seg(0xE0, u8(ascii('JFIF'), new Uint8Array(10))), body(20, 900));
  const screennail = u8(SOI, seg(0xE0, u8(ascii('JFIF'), new Uint8Array(10))), body(30, 150));
  const thumb = u8(SOI, body(40, 80));
  const NEW = '2026:10:05 19:20:45';
  const out = Exif.transplant(encoded, file, info, {
    date: naive(NEW), width: 3000, height: 4000, resetOrientation: true, thumb, screennail,
  });
  const o = Exif.read(out);
  assert.equal(o.date, naive(NEW));
  const view = new DataView(out.buffer, out.byteOffset);
  const field = (tag) => view.getUint16(o.app1.start + 10 + o.fields[tag].valOff, true);
  assert.equal(field(0xA002), 3000);
  assert.equal(field(0xA003), 4000);
  assert.equal(o.thumb.len, thumb.length);
  assert.equal(o.appSegs.length, 1, 'Samsung APP15 block kept');
  assert.equal(o.segments.filter((s) => s.marker === 0xE0).length, 0, 'encoder APP0 dropped');
  // MPF: image 1 = main JPEG, image 2 = screennail right after it
  const [e1, e2] = o.mpf.entries;
  assert.equal(o.mpf.tiffStart + e2.offset, e1.size);
  assert.equal(e1.size + e2.size, out.length);
  assert.deepEqual([out[e1.size - 2], out[e1.size - 1]], EOI);
  assert.equal(screennailDate(out, o), NEW);
});

test('thumbRoom reports the space left in the 64 KB EXIF block', () => {
  const { file } = cameraFile();
  const info = Exif.read(file);
  assert.equal(Exif.thumbRoom(info), 0xFFFF - 8 - info.thumb.off);
  assert.equal(Exif.thumbRoom(Exif.read(u8(SOI, body(1)))), 0);
});

// ---------- real photos (optional, read-only) ----------
const samples = process.env.ES70_SAMPLES;
test('real photos: parse and lossless date rewrite', { skip: !samples && 'set ES70_SAMPLES to a DCIM folder' }, () => {
  const files = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (/\.jpe?g$/i.test(n)) files.push(p); } };
  walk(samples);
  const pick = files.filter((_, i) => i % Math.max(1, Math.floor(files.length / 25)) === 0);
  assert.ok(pick.length > 0);
  for (const f of pick) {
    const bytes = new Uint8Array(readFileSync(f));
    const info = Exif.read(bytes);
    assert.ok(info.hasExif && info.date != null, f);
    const out = Exif.rewriteDatesOnly(bytes, info, info.date + 86400000);
    assert.equal(out.length, bytes.length, f);
    const sos = info.segments.find((s) => s.marker === 0xDA);
    const at = info.mpf ? info.mpf.tiffStart + info.mpf.entries[1].offset : bytes.length;
    assert.deepEqual(out.subarray(sos.start, at), bytes.subarray(sos.start, at), f + ': image data must not change');
    assert.equal(Exif.read(out).date, info.date + 86400000, f);
  }
});
