// Unit checks for the pure logic: the pen engine (smoothing, widths, the
// outline, bounds and the export crop), page coordinates (view to display to
// PDF user space on rotated pages, offset crop boxes and different page
// sizes), flattening with pdf-lib on real PDFs, free versus Pro, the library
// and recent lists, fonts and licences, trial and plan rules, the rating
// guard, and the app config. Run with `npm test` (Node 22+ strips the
// TypeScript types itself).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const { PDFDocument, StandardFonts, degrees, decodePDFRawStream, PDFRawStream, PDFArray, PDFName, PDFStream } = require('pdf-lib');

const S = await import('../src/stroke.ts');
const P = await import('../src/placement.ts');
const F = await import('../src/flatten.ts');
const G = await import('../src/gates.ts');
const L = await import('../src/library.ts');
const T = await import('../src/fonts.ts');
const O = await import('../src/offer.ts');
const U = await import('../src/rules.ts');
const SM = await import('../src/sample.ts');

const ROOT = new URL('..', import.meta.url).pathname;
const close = (a, b, eps = 1e-6, msg) => assert.ok(Math.abs(a - b) <= eps, msg ?? `${a} is not within ${eps} of ${b}`);

/** A stroke along a path, `ms` apart, with optional force. */
const stroke = (pen, xy, ms = 10, force = 0, size = 1) => ({ pen, size, pts: xy.map(([x, y], i) => [x, y, i * ms, force]) });
const line = (x0, y0, x1, y1, n = 20) => Array.from({ length: n + 1 }, (_, i) => [x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n]);
const wave = (n = 60) => Array.from({ length: n + 1 }, (_, i) => [10 + i * 5, 100 + 30 * Math.sin(i / 5)]);
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;

// ---------- the pen engine ----------

test('smoothing: passes through every touch point, resamples evenly, keeps time and force in order', () => {
  const keys = [[0, 0, 0, 0.2], [40, 30, 40, 0.4], [80, 0, 80, 0.6], [120, 30, 120, 0.8]];
  const out = S.smooth(keys, 2);
  for (const k of keys) assert.ok(out.some((p) => Math.hypot(p[0] - k[0], p[1] - k[1]) < 1e-6), `missing ${k}`);
  for (let i = 1; i < out.length; i++) {
    const d = Math.hypot(out[i][0] - out[i - 1][0], out[i][1] - out[i - 1][1]);
    assert.ok(d <= 2.6, `gap ${d}`);
    assert.ok(out[i][2] >= out[i - 1][2], 'time goes forward');
    assert.ok(out.every((p) => p.every(Number.isFinite)));
  }
  // The curve is smooth between points: the middle of a segment leaves the straight chord.
  const mid = out.find((p) => Math.abs(p[0] - 20) < 1.5);
  assert.ok(Math.abs(mid[1] - 15) > 0.3, 'not a straight line');
});

test('smoothing: no loops on a sharp turn (centripetal), and duplicates and jitter are dropped', () => {
  const zig = S.smooth([[0, 0, 0, 0], [100, 0, 10, 0], [100.5, 0.2, 11, 0], [0, 4, 20, 0]], 2);
  // Never overshoots far past the turn.
  assert.ok(Math.max(...zig.map((p) => p[0])) < 106);
  const d = S.dedupe([[0, 0, 0, 0], [0.1, 0.1, 1, 0], [0.2, 0, 2, 0], [5, 5, 3, 0]]);
  assert.deepEqual(d.map((p) => p[0]), [0, 5]);
  assert.equal(S.smooth([[3, 4, 0, 0]]).length, 1);
});

test('pens: Ballpoint even and thin, Marker even and bold, thicker steps are thicker', () => {
  const pts = wave();
  const bp = S.layout(stroke('ballpoint', pts));
  const mk = S.layout(stroke('marker', pts));
  const mid = (s) => s.r.slice(10, -10);
  assert.ok(Math.max(...mid(bp)) - Math.min(...mid(bp)) < 1e-9, 'ballpoint is even');
  assert.ok(Math.max(...mid(mk)) - Math.min(...mid(mk)) < 1e-9, 'marker is even');
  assert.ok(mean(mid(mk)) > mean(mid(bp)) * 2.5);
  const r = [0, 1, 2].map((size) => mean(mid(S.layout(stroke('ballpoint', pts, 10, 0, size)))));
  assert.ok(r[0] < r[1] && r[1] < r[2]);
});

test('pens: Ink is thicker slow than fast, follows Pencil force, and tapers at the ends', () => {
  const pts = line(0, 0, 300, 0, 60);
  const slow = S.layout(stroke('ink', pts, 40));
  const fast = S.layout(stroke('ink', pts, 2));
  const mid = (s) => mean(s.r.slice(40, -40));
  assert.ok(mid(slow) > mid(fast) * 1.6, `${mid(slow)} vs ${mid(fast)}`);
  assert.ok(S.inkSpeedFactor(0) > S.inkSpeedFactor(1) && S.inkSpeedFactor(1) > S.inkSpeedFactor(5));
  const light = S.layout(stroke('ink', pts, 10, 0.1));
  const hard = S.layout(stroke('ink', pts, 10, 0.9));
  assert.ok(mid(hard) > mid(light) * 1.8);
  assert.ok(slow.r[0] < mid(slow) * 0.8 && slow.r[slow.r.length - 1] < mid(slow) * 0.8, 'tapered ends');
});

test('pens: Fountain is thick on down-strokes and thin on up-strokes', () => {
  const down = S.layout(stroke('fountain', line(0, 0, 10, 200, 40)));
  const up = S.layout(stroke('fountain', line(0, 200, 10, 0, 40)));
  const mid = (s) => mean(s.r.slice(20, -20));
  assert.ok(mid(down) > mid(up) * 2.5, `${mid(down)} vs ${mid(up)}`);
  assert.ok(S.fountainFactor(1) > S.fountainFactor(0) && S.fountainFactor(0) > S.fountainFactor(-1));
});

test('outline: every piece is wound the same way (nonzero fill unions them), with caps; a tap is a dot', () => {
  const d = S.strokePath(stroke('ink', wave()));
  assert.ok(d.startsWith('M') && !/NaN|Infinity/.test(d));
  // Every quad has positive signed area in screen coordinates, the same winding the round caps use.
  const quads = [...d.matchAll(/M([-\d.]+) ([-\d.]+)L([-\d.]+) ([-\d.]+)L([-\d.]+) ([-\d.]+)L([-\d.]+) ([-\d.]+)Z/g)];
  assert.ok(quads.length > 50);
  for (const q of quads) {
    const n = q.slice(1).map(Number);
    assert.ok(S.signedArea2([n[0], n[2], n[4], n[6]], [n[1], n[3], n[5], n[7]]) >= -1e-6);
  }
  assert.ok((d.match(/A/g) ?? []).length >= 4, 'round caps');
  const dot = S.strokePath(stroke('ink', [[10, 10]]));
  assert.match(dot, /^M[\d.]+ 10A/);
  // A sharp hairpin still gives only positive pieces.
  const hair = S.strokePath(stroke('marker', [[0, 0], [100, 0], [0, 2]]));
  for (const q of hair.matchAll(/M([-\d.]+) ([-\d.]+)L([-\d.]+) ([-\d.]+)L([-\d.]+) ([-\d.]+)L([-\d.]+) ([-\d.]+)Z/g)) {
    const n = q.slice(1).map(Number);
    assert.ok(S.signedArea2([n[0], n[2], n[4], n[6]], [n[1], n[3], n[5], n[7]]) >= -1e-6);
  }
});

test('auto-crop: bounds include the line width; the crop adds a small even margin and snaps to whole points', () => {
  const st = stroke('marker', line(50, 80, 250, 80));
  const b = S.strokesBounds([st]);
  const r = S.layout(st).r[10];
  close(b.x, 50 - r, 1e-6);
  close(b.width, 200 + 2 * r, 1e-6);
  close(b.height, 2 * r, 1e-6);
  const c = S.cropRect(b);
  const m = Math.min(16, Math.max(4, b.width * 0.04)); // 8.x for this one
  assert.ok(c.x <= b.x - m && c.x > b.x - m - 1);
  assert.ok(c.x + c.width >= b.x + b.width + m && c.x + c.width < b.x + b.width + m + 1);
  for (const v of [c.x, c.y, c.width, c.height]) assert.equal(v, Math.round(v));
  // Small marks get at least 4 points, big ones at most 16.
  const tiny = S.cropRect({ x: 10, y: 10, width: 20, height: 5 });
  assert.equal(tiny.x, 6);
  const huge = S.cropRect({ x: 0, y: 0, width: 2000, height: 100 });
  assert.equal(huge.x, -16);
  assert.deepEqual(S.pixelSize({ x: 0, y: 0, width: 120, height: 40 }, 3), { width: 360, height: 120 });
  assert.deepEqual(S.pixelSize({ x: 0, y: 0, width: 120, height: 40 }, 2), { width: 240, height: 80 });
  assert.equal(S.strokesBounds([]), null);
  assert.equal(S.hasInk([]), false);
  // Several strokes: the union.
  const u = S.strokesBounds([st, stroke('marker', line(100, 20, 100, 40))]);
  assert.ok(u.y < 20 && u.y + u.height > 80);
});

test('wide mode: fitting strokes into a smaller pad keeps their shape and line weight; ones that fit are untouched', () => {
  // A calm hand (about 0.2 points per ms), so no width sits at the engine's thinnest floor.
  const st = [stroke('ink', line(0, 100, 700, 100, 200), 20)];
  const fit = S.fitStrokes(st, 361, 232);
  const b = S.strokesBounds(fit);
  assert.ok(b.x >= 0 && b.x + b.width <= 361 && b.y >= 0 && b.y + b.height <= 232);
  const k = fit[0].k;
  assert.ok(k < 1);
  const midMean = (s) => mean(s.r.slice(Math.floor(s.r.length / 3), Math.floor((2 * s.r.length) / 3)));
  close(midMean(S.layout(fit[0])) / midMean(S.layout(st[0])), k, k * 0.01);
  const inside = [stroke('ink', line(20, 20, 100, 40))];
  assert.equal(S.fitStrokes(inside, 361, 232), inside);
  const back = S.scaleStrokes(S.scaleStrokes(inside, 2.5), 1 / 2.5);
  close(back[0].pts[5][0], inside[0].pts[5][0], 1e-9);
  close(back[0].k, 1, 1e-12);
  const c = S.compactStroke({ pen: 'ink', size: 1, pts: [[1.234, 5.678, 12.6, 0.456]] });
  assert.deepEqual(c.pts[0], [1.2, 5.7, 13, 0.46]);
});

// ---------- page coordinates ----------

const PAGES = [
  { name: 'Letter', x: 0, y: 0, width: 612, height: 792, rotation: 0 },
  { name: 'A4 at 90', x: 0, y: 0, width: 595.28, height: 841.89, rotation: 90 },
  { name: 'Letter at 180', x: 0, y: 0, width: 612, height: 792, rotation: 180 },
  { name: 'A4 landscape at 270', x: 0, y: 0, width: 841.89, height: 595.28, rotation: 270 },
  { name: 'Legal, crop box offset', x: 36, y: 18, width: 540, height: 972, rotation: 0 },
  { name: 'offset crop at 90', x: 20, y: 30, width: 500, height: 700, rotation: -270 },
  { name: 'offset crop at 270', x: 20, y: 30, width: 500, height: 700, rotation: 630 },
];

test('rotation: normalised to 0, 90, 180, 270 (negatives and over 360 too); the shown size swaps at 90 and 270', () => {
  assert.deepEqual([0, 90, 180, 270, 360, -90, 450, 630, -270, 89].map(P.normRotation), [0, 90, 180, 270, 0, 270, 90, 270, 90, 90]);
  assert.deepEqual(P.displaySize(PAGES[0]), { width: 612, height: 792 });
  assert.deepEqual(P.displaySize(PAGES[1]), { width: 841.89, height: 595.28 });
  assert.deepEqual(P.displaySize(PAGES[3]), { width: 595.28, height: 841.89 });
});

test('view to PDF: the shown top-left corner and every corner land where a viewer shows them, on every page', () => {
  for (const p of PAGES) {
    const s = P.displaySize(p);
    // Display corners to user space, and back.
    for (const [dx, dy] of [[0, 0], [s.width, 0], [0, s.height], [s.width, s.height], [123.4, 56.7]]) {
      const u = P.displayToPdf(p, dx, dy);
      assert.ok(u.x >= p.x - 1e-9 && u.x <= p.x + p.width + 1e-9 && u.y >= p.y - 1e-9 && u.y <= p.y + p.height + 1e-9, `${p.name} outside`);
      const back = P.pdfToDisplay(p, u.x, u.y);
      close(back.x, dx, 1e-9, `${p.name} x`);
      close(back.y, dy, 1e-9, `${p.name} y`);
    }
  }
  // Concrete: what is shown at the top left is the user-space corner that the rotation brings up there.
  assert.deepEqual(P.displayToPdf(PAGES[0], 0, 0), { x: 0, y: 792 });
  assert.deepEqual(P.displayToPdf({ ...PAGES[1], width: 600, height: 800 }, 0, 0), { x: 0, y: 0 });
  assert.deepEqual(P.displayToPdf(PAGES[2], 0, 0), { x: 612, y: 0 });
  assert.deepEqual(P.displayToPdf({ x: 0, y: 0, width: 800, height: 600, rotation: 270 }, 0, 0), { x: 800, y: 600 });
  assert.deepEqual(P.displayToPdf(PAGES[4], 0, 0), { x: 36, y: 990 });
});

test('view to page: fitting a page into the screen, and touches back to page points', () => {
  const f = P.fitRect({ width: 612, height: 792 }, { width: 361, height: 520 });
  close(f.scale, 361 / 612);
  close(f.width, 361);
  close(f.y, (520 - 792 * f.scale) / 2);
  const wide = P.fitRect({ width: 842, height: 595 }, { width: 361, height: 520 });
  close(wide.width, 361);
  assert.ok(wide.height < 520);
  const pt = P.viewToDisplay(f, f.x + 180.5, f.y + 260);
  close(pt.x, 180.5 / f.scale);
  assert.deepEqual(P.fitRect({ width: 0, height: 10 }, { width: 10, height: 10 }).width, 0);
});

test('boxes: kept on the page with their shape; pinch scales about the center; the handle resizes from the top left', () => {
  const page = { width: 612, height: 792 };
  const c = P.clampBox({ x: 600, y: -20, width: 200, height: 50 }, page);
  assert.deepEqual([c.x, c.y, c.width, c.height], [412, 0, 200, 50]);
  const big = P.clampBox({ x: 0, y: 0, width: 1224, height: 306 }, page);
  close(big.width, 612);
  close(big.height, 153);
  const tiny = P.clampBox({ x: 10, y: 10, width: 4, height: 1 }, page);
  assert.equal(tiny.height, 8);
  assert.equal(tiny.width, 32);
  const s = P.scaleBox({ x: 100, y: 100, width: 100, height: 40 }, 2);
  assert.deepEqual([s.x, s.y, s.width, s.height], [50, 80, 200, 80]);
  const r = P.resizeBox({ x: 10, y: 10, width: 100, height: 50 }, 20, 2);
  assert.deepEqual([r.x, r.y, r.width, r.height], [10, 10, 120, 60]);
  for (const kind of ['signature', 'initials', 'date', 'text']) {
    const b = P.defaultBox(page, 3, kind);
    assert.ok(b.x >= 0 && b.x + b.width <= page.width && b.y + b.height <= page.height, kind);
  }
});

test('hit testing: the handle of the selected one resizes, the topmost one under the finger moves, empty paper grabs nothing', () => {
  const ps = [
    { id: 'a', page: 0, kind: 'signature', x: 100, y: 100, width: 200, height: 60 },
    { id: 'b', page: 0, kind: 'date', x: 150, y: 120, width: 100, height: 20 },
    { id: 'c', page: 1, kind: 'signature', x: 100, y: 100, width: 200, height: 60 },
  ];
  const o = { handle: 10, slop: 4 };
  assert.deepEqual(P.hitTest(ps, 0, 160, 125, o), { id: 'b', mode: 'move' });
  assert.deepEqual(P.hitTest(ps, 0, 110, 110, o), { id: 'a', mode: 'move' });
  assert.deepEqual(P.hitTest(ps, 0, 305, 165, { ...o, selectedId: 'a' }), { id: 'a', mode: 'resize' });
  assert.equal(P.hitTest(ps, 0, 500, 500, o), null);
  assert.deepEqual(P.hitTest(ps, 1, 110, 110, o), { id: 'c', mode: 'move' });
  assert.deepEqual(P.toFront(ps, 'a').map((p) => p.id), ['b', 'c', 'a']);
  // A small placement: its middle moves it even though the handle zone reaches it; its corner still resizes.
  const small = [{ id: 's', page: 0, kind: 'initials', x: 100, y: 100, width: 30, height: 20 }];
  const big = { handle: 37, slop: 4, selectedId: 's' };
  assert.deepEqual(P.hitTest(small, 0, 115, 110, big), { id: 's', mode: 'move' });
  assert.deepEqual(P.hitTest(small, 0, 128, 118, big), { id: 's', mode: 'resize' });
  assert.deepEqual(P.hitTest(small, 0, 140, 125, big), { id: 's', mode: 'resize' }, 'just outside the corner');
});

// ---------- flattening with pdf-lib ----------

// A 4 by 2 PNG with an alpha channel.
const PNG = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAAB/qH1jAAAAEklEQVR42mP8z8DwnwEJMOLjAwCYWQX/XNj9kAAAAABJRU5ErkJggg==', 'base64'));

async function samplePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const p of PAGES) {
    const page = doc.addPage([p.x + p.width + 40, p.y + p.height + 40]);
    page.setCropBox(p.x, p.y, p.width, p.height);
    page.setRotation(degrees(p.rotation));
    page.drawText(p.name, { x: p.x + 20, y: p.y + 20, size: 12, font });
  }
  return doc.save();
}

/** The content-stream operators of a page, decoded. */
function contentOf(page) {
  const c = page.node.Contents();
  const streams = c instanceof PDFArray ? c.asArray().map((r) => page.doc.context.lookup(r)) : [c];
  return streams
    .map((s) => (s instanceof PDFRawStream ? Buffer.from(decodePDFRawStream(s).decode()).toString('latin1') : Buffer.from(s.getContents()).toString('latin1')))
    .join('\n');
}

/** Where each drawn image lands, as a box in display points: the unit square through the image's cm matrix, then to display. */
function imageBoxes(page, box) {
  const ops = contentOf(page);
  const out = [];
  // pdf-lib writes translate, rotate and scale as separate cm operators; multiply them in order.
  for (const block of ops.split(/\bq\b/).slice(1)) {
    const m = block.match(/\/(\S+) Do/);
    if (!m || !/Image/.test(m[1])) continue;
    let M = [1, 0, 0, 1, 0, 0];
    for (const cm of block.matchAll(/([-\d.e]+) ([-\d.e]+) ([-\d.e]+) ([-\d.e]+) ([-\d.e]+) ([-\d.e]+) cm/g)) {
      const [a, b, c, d, e, f] = cm.slice(1).map(Number);
      M = [a * M[0] + b * M[2], a * M[1] + b * M[3], c * M[0] + d * M[2], c * M[1] + d * M[3], e * M[0] + f * M[2] + M[4], e * M[1] + f * M[3] + M[5]];
    }
    const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([u, v]) => P.pdfToDisplay(box, M[0] * u + M[2] * v + M[4], M[1] * u + M[3] * v + M[5]));
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    // Upright as shown: image x runs left to right and image y runs up on screen.
    out.push({ x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys), right: pts[1].x > pts[0].x, up: pts[2].y < pts[0].y });
  }
  return out;
}

test('flatten: page count unchanged, the PNG embedded on the right pages, upright where it was placed, the original untouched', async () => {
  const original = await samplePdf();
  const before = createHash('sha256').update(original).digest('hex');
  const pages = await F.readPages(original);
  assert.equal(pages.length, PAGES.length);
  for (let i = 0; i < PAGES.length; i++) {
    for (const k of ['x', 'y', 'width', 'height']) close(pages[i][k], PAGES[i][k], 0.01, `${PAGES[i].name} ${k}`);
    assert.equal(P.normRotation(pages[i].rotation), P.normRotation(PAGES[i].rotation));
  }
  const items = pages.flatMap((p, i) => {
    const s = P.displaySize(p);
    return [
      { kind: 'image', page: i, x: s.width - 230, y: s.height - 110, width: 200, height: 80, png: PNG },
      { kind: 'text', page: i, x: 40, y: 40, width: 260, height: 20, text: 'Nov 3, 2026' },
    ];
  });
  const out = await F.flattenPdf(original, items, { watermark: false });
  assert.equal(createHash('sha256').update(original).digest('hex'), before, 'the input bytes were not changed');
  const doc = await PDFDocument.load(out);
  assert.equal(doc.getPageCount(), PAGES.length);
  doc.getPages().forEach((page, i) => {
    const xo = page.node.Resources().lookup(PDFName.of('XObject'));
    assert.ok(xo && xo.keys().length >= 1, `image on page ${i}`);
    const shown = imageBoxes(page, pages[i]);
    assert.equal(shown.length, 1, PAGES[i].name);
    const want = items[i * 2];
    for (const k of ['x', 'y', 'width', 'height']) close(shown[0][k], want[k], 0.01, `${PAGES[i].name} ${k}: ${shown[0][k]} vs ${want[k]}`);
    assert.ok(shown[0].right && shown[0].up, `${PAGES[i].name} upright`);
    assert.match(contentOf(page), /Tj|TJ/, 'text drawn');
  });
});

test('flatten: only pages with placements change; the corner mark only when asked; text never wider than its box', async () => {
  const original = await samplePdf();
  const items = [{ kind: 'image', page: 2, x: 10, y: 10, width: 50, height: 20, png: PNG }];
  const plain = await PDFDocument.load(await F.flattenPdf(original, items, { watermark: false }));
  const marked = await PDFDocument.load(await F.flattenPdf(original, items, { watermark: true }));
  const hex = Buffer.from(F.MARK_TEXT, 'latin1').toString('hex').toUpperCase();
  assert.ok(!contentOf(plain.getPage(2)).toUpperCase().includes(hex));
  assert.ok(contentOf(marked.getPage(2)).toUpperCase().includes(hex), 'mark on the signed page');
  assert.ok(!contentOf(marked.getPage(0)).toUpperCase().includes(hex), 'not on pages without placements');
  assert.ok(!/ Do\b/.test(contentOf(plain.getPage(0))), 'nothing drawn on a page without placements');
  const helv = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
  assert.equal(F.encodable(helv, 'José ✓ 日本'), 'José ? ??');
  const tight = await PDFDocument.load(await F.flattenPdf(original, [{ kind: 'text', page: 0, x: 10, y: 10, width: 30, height: 20, text: 'A very long line of text' }]));
  // The last font size set on the page is the stamp's (the sample's own label comes first).
  const size = Number(contentOf(tight.getPage(0)).match(/([\d.]+) Tf/g).pop().split(' ')[0]);
  assert.ok(size < 14 * 0.7, `shrunk to ${size}`);
});

test('photos: a photo becomes a one-page PDF in its own shape, long side 842 points', async () => {
  const pdf = await F.imageToPdf({ bytes: PNG, format: 'png', width: 4, height: 2 });
  const pages = await F.readPages(pdf);
  assert.equal(pages.length, 1);
  close(pages[0].width, 842, 0.01);
  close(pages[0].height, 421, 0.01);
});

test('file names: "<original> signed.pdf", never the original name, numbered when taken', () => {
  assert.equal(F.signedName('Lease.pdf'), 'Lease signed.pdf');
  assert.equal(F.signedName('Offer letter.PDF', ['offer letter signed.pdf']), 'Offer letter signed 2.pdf');
  assert.equal(F.signedName('W-9.pdf', ['W-9 signed.pdf', 'W-9 signed 2.pdf']), 'W-9 signed 3.pdf');
  assert.equal(F.signedName('IMG_2041.HEIC', [], 'jpg'), 'IMG_2041 signed.jpg');
  assert.equal(F.signedName('file:///x/Inbox/Permission slip.pdf'), 'Permission slip signed.pdf');
  assert.equal(F.signedName('a/b:c?.pdf'), 'b c signed.pdf');
  assert.equal(F.signedName('.pdf'), 'Document signed.pdf');
  assert.notEqual(F.signedName('Lease.pdf'), 'Lease.pdf');
});

// ---------- free and Pro ----------

test('gates: the first export and the first document are free and clean; after that the paywall first, and the mark if it is closed', () => {
  const none = { exports: 0, documents: 0 };
  const used = { exports: 1, documents: 1 };
  assert.deepEqual(G.exportDecision(false, none), { paywall: false, watermark: false });
  assert.deepEqual(G.documentDecision(false, none), { paywall: false, watermark: false });
  assert.deepEqual(G.exportDecision(false, used), { paywall: true, watermark: true });
  assert.deepEqual(G.documentDecision(false, { exports: 0, documents: 3 }), { paywall: true, watermark: true });
  // Exports and documents are counted apart.
  assert.deepEqual(G.documentDecision(false, { exports: 5, documents: 0 }), { paywall: false, watermark: false });
  assert.deepEqual(G.exportDecision(true, { exports: 99, documents: 99 }), { paywall: false, watermark: false });
  assert.deepEqual(G.afterPaywall({ paywall: true, watermark: true }, true), { paywall: false, watermark: false });
  assert.deepEqual(G.afterPaywall({ paywall: true, watermark: true }, false), { paywall: false, watermark: true });
  assert.equal(G.previewShowsMark(false, none), false);
  assert.equal(G.previewShowsMark(false, used), true);
  assert.equal(G.previewShowsMark(true, used), false);
});

test('gates: Ink and Ballpoint and four fonts are free; Marker, Fountain, eight fonts, initials and stamps are Pro; the library never is', () => {
  assert.deepEqual(['ink', 'ballpoint', 'marker', 'fountain'].map((p) => G.canUsePen(p, false)), [true, true, false, false]);
  assert.ok(['ink', 'ballpoint', 'marker', 'fountain'].every((p) => G.canUsePen(p, true)));
  const freeFonts = T.SCRIPT_FONTS.filter((f) => G.canUseFont(f.id, false));
  assert.equal(freeFonts.length, 4);
  assert.ok(G.canUseFont(T.DEFAULT_FONT, false), 'the default font is free');
  assert.ok(T.SCRIPT_FONTS.every((f) => G.canUseFont(f.id, true)));
  assert.equal(G.canUseFont('nope', true), false);
  assert.equal(G.canUseStamp('signature', false), true);
  assert.deepEqual(['initials', 'date', 'text'].map((s) => G.canUseStamp(s, false)), [false, false, false]);
  assert.ok(['initials', 'date', 'text'].every((s) => G.canUseStamp(s, true)));
  assert.equal(G.canMakeInitials(false), false);
  assert.equal(G.canUseLibrary(false), true);
});

// ---------- library and recent documents ----------

const mark = (png) => ({ art: { kind: 'typed', text: 'Jordan Ellis', fontId: 'dancing' }, png, crop: { x: 0, y: 0, width: 300, height: 100 } });
const sig = (id, o = {}) => ({ id, name: id, ink: 'black', main: mark(`${id}.png`), isDefault: false, createdAt: 1, ...o });

test('library: the first is the default; deleting the default passes it on; reorder, rename, default', () => {
  let list = L.addSignature([], sig('a'));
  assert.equal(list[0].isDefault, true);
  list = L.addSignature(list, sig('b'));
  assert.deepEqual(list.map((s) => [s.id, s.isDefault]), [['b', false], ['a', true]]);
  list = L.setDefault(list, 'b');
  assert.equal(L.defaultSignature(list).id, 'b');
  list = L.removeSignature(list, 'b');
  assert.equal(L.defaultSignature(list).id, 'a');
  list = L.addSignature(list, sig('c'));
  assert.deepEqual(L.moveSignature(list, 'a', -1).map((s) => s.id), ['a', 'c']);
  assert.equal(L.moveSignature(list, 'c', -1), list, 'the top stays put');
  assert.equal(L.renameSignature(list, 'c', '  Brian, blue ink  ')[0].name, 'Brian, blue ink');
  assert.equal(L.renameSignature(list, 'c', '   '), list);
  assert.equal(L.defaultSignature([]), null);
  assert.equal(L.suggestName({ kind: 'drawn', strokes: [] }, 'blue', []), 'Signature, blue ink');
  assert.equal(L.suggestName({ kind: 'typed', text: 'Jordan Ellis', fontId: 'x' }, 'navy', [sig('x', { name: 'Jordan, navy ink' })]), 'Jordan 2, navy ink');
  close(L.aspectOf(mark('m.png')), 3);
});

test('library file: round-trips, skips what it cannot read, exactly one default, and lists the PNGs to keep', () => {
  const list = [sig('a', { isDefault: true, initials: mark('a-i.png') }), sig('b')];
  const back = L.parseLibrary(L.libraryJson(list));
  assert.deepEqual(back, list);
  assert.deepEqual(L.parseLibrary('not json'), []);
  assert.deepEqual(L.parseLibrary(null), []);
  const messy = JSON.stringify({ signatures: [{ id: 'x' }, { ...sig('y'), ink: 'purple', isDefault: true }, { ...sig('z'), isDefault: true, futureField: 1 }] });
  const p = L.parseLibrary(messy);
  assert.deepEqual(p.map((s) => [s.id, s.ink, s.isDefault]), [['y', 'black', true], ['z', 'black', false]]);
  const none = L.parseLibrary(JSON.stringify({ signatures: [sig('q')] }));
  assert.equal(none[0].isDefault, true);
  assert.deepEqual([...L.referencedFiles(list)].sort(), ['a-i.png', 'a.png', 'b.png']);
  const drawn = { ...sig('d'), main: { ...mark('d.png'), art: { kind: 'drawn', strokes: [{ pen: 'ink', size: 1, pts: [[1, 2, 0, 0]] }] } } };
  assert.equal(L.parseLibrary(L.libraryJson([drawn]))[0].main.art.strokes[0].pts[0][0], 1);
});

test('recent documents: newest first, 20 kept, the ones that fall off are returned so their files go', () => {
  const doc = (i) => ({ id: `d${i}`, name: `Doc ${i} signed.pdf`, file: `Doc ${i} signed.pdf`, pages: 2, signedAt: i, format: 'pdf' });
  let list = [];
  let dropped = [];
  for (let i = 1; i <= 23; i++) ({ list, dropped } = L.addRecent(list, doc(i)));
  assert.equal(list.length, 20);
  assert.equal(list[0].id, 'd23');
  assert.deepEqual(dropped.map((d) => d.id), ['d3']);
  assert.deepEqual(L.parseRecent(L.recentJson(list)), list);
  assert.deepEqual(L.parseRecent('{"documents":[{"id":1}]}'), []);
  assert.equal(L.removeRecent(list, 'd23').length, 19);
  assert.notEqual(L.newId(1, () => 0.1), L.newId(1, () => 0.9));
});

// ---------- fonts ----------

test('fonts: twelve script fonts, each bundled with its SIL OFL licence, none of the Apache ones', () => {
  assert.equal(T.SCRIPT_FONTS.length, 12);
  assert.equal(new Set(T.SCRIPT_FONTS.map((f) => f.family)).size, 12);
  for (const f of T.SCRIPT_FONTS) assert.ok(existsSync(`${ROOT}assets/fonts/script/${f.file}`), f.file);
  const licences = readdirSync(`${ROOT}assets/fonts/licences`);
  assert.equal(licences.length, 12);
  for (const l of licences) assert.match(readFileSync(`${ROOT}assets/fonts/licences/${l}`, 'utf8'), /SIL Open Font License, Version 1\.1/);
  assert.match(readFileSync(`${ROOT}assets/fonts/OFL-Newsreader.txt`, 'utf8'), /SIL Open Font License/);
  assert.ok(!T.SCRIPT_FONTS.some((f) => /satisfy|homemade|yellowtail/i.test(f.name)));
  const files = readFileSync(`${ROOT}src/fontFiles.ts`, 'utf8');
  for (const f of T.SCRIPT_FONTS) assert.ok(files.includes(`'${f.file}': require('../assets/fonts/script/${f.file}')`), f.file);
  assert.equal(T.initialsOf('Brian W. Kershner'), 'BWK');
  assert.equal(T.initialsOf('  jordan   ellis '), 'JE');
  assert.equal(T.initialsOf('Anne-Marie de la Cruz'), 'AMD');
  assert.equal(T.fontById('missing').id, 'dancing');
});

// ---------- trial, plans and the rating guard ----------

test('trial: "3 days free" only for a free intro offer this Apple ID can still get', () => {
  const intro = { price: 0, periodNumberOfUnits: 3, periodUnit: 'DAY' };
  assert.equal(O.trialLength(intro), '3 days');
  assert.equal(O.trialLength({ ...intro, periodNumberOfUnits: 1, periodUnit: 'WEEK' }), '1 week');
  assert.equal(O.trialLength({ ...intro, price: 0.99 }), null);
  assert.equal(O.trialLength(null), null);
  assert.equal(O.trialLabelFrom(intro, true), '3 days free');
  assert.equal(O.trialLabelFrom(intro, false), null);
});

test('trial reminder: a day before the trial ends; sandbox-short or unknown ends fall back to 2 days out', () => {
  const H = 3_600_000;
  const now = Date.UTC(2026, 10, 3, 12);
  assert.equal(O.trialReminderAt(now + 72 * H, now), now + 48 * H);
  assert.equal(O.trialReminderAt(now + 5 * 60_000, now), now + 48 * H);
  assert.equal(O.trialReminderAt(null, now), now + 48 * H);
});

test('plans: three rows; weekly first and preselected on onboarding, lifetime in the app; disclosure has every price', () => {
  assert.deepEqual(O.planOrder(true), ['WEEKLY', 'ANNUAL', 'LIFETIME']);
  assert.deepEqual(O.planOrder(false), ['LIFETIME', 'ANNUAL', 'WEEKLY']);
  assert.equal(O.preselect(['ANNUAL', 'WEEKLY', 'LIFETIME'], true), 'WEEKLY');
  assert.equal(O.preselect(['ANNUAL', 'WEEKLY', 'LIFETIME'], false), 'LIFETIME');
  assert.equal(O.preselect(['ANNUAL', 'WEEKLY'], false), 'ANNUAL');
  assert.equal(O.preselect([], true), null);
  assert.equal(O.planTypeOf('LIFETIME'), 'LIFETIME');
  assert.equal(O.planTypeOf('MONTHLY'), null);
  assert.equal(O.planTitle('LIFETIME'), 'Lifetime, pay once');
  const d = O.disclosureText({ weekly: '$4.99', yearly: '$19.99', lifetime: '$39.99', trialLength: '3 days' });
  assert.match(d, /Weekly \$4\.99\/week .*3 days free/);
  assert.match(d, /Yearly \$19\.99\/year/);
  assert.match(d, /Lifetime \$39\.99 is a one-time purchase/);
  assert.match(O.disclosureText({}), /lifetime/);
  assert.equal(O.yearlySavingPct(4.99, 19.99), 92);
  assert.equal(O.yearlySavingPct(1, 100), null);
});

test('rating prompt: never while a document is open, once per launch, each trigger once; onboarding only picks the first tab', () => {
  assert.equal(U.reviewAllowed({ docOpen: false, askedThisLaunch: false, triggerUsed: false }), true);
  assert.equal(U.reviewAllowed({ docOpen: true, askedThisLaunch: false, triggerUsed: false }), false);
  assert.equal(U.reviewAllowed({ docOpen: false, askedThisLaunch: true, triggerUsed: false }), false);
  assert.equal(U.reviewAllowed({ docOpen: false, askedThisLaunch: false, triggerUsed: true }), false);
  assert.equal(U.firstTabFor('document'), 'documents');
  assert.equal(U.firstTabFor('image'), 'create');
  assert.equal(U.firstTabFor('both'), 'create');
  assert.equal(U.firstTabFor(null), 'create');
  assert.match(U.dayKey(Date.now()), /^\d{4}-\d{2}-\d{2}$/);
});

// ---------- onboarding: the sample signature playing back ----------

test('playback: strokes appear in order at the speed they were drawn, with a pause between, and end whole', () => {
  const a = stroke('ink', line(0, 0, 100, 0, 10), 10); // 100 ms
  const b = stroke('ink', line(0, 20, 100, 20, 10), 10); // 100 ms
  assert.equal(S.playLength([a, b], 50), 250);
  assert.deepEqual(S.strokesAt([a, b], -1, 50), []);
  assert.equal(S.strokesAt([a, b], 0, 50)[0].pts.length, 1, 'the first point at once');
  assert.equal(S.strokesAt([a, b], 45, 50)[0].pts.length, 5);
  assert.equal(S.strokesAt([a, b], 120, 50).length, 1, 'between strokes: only the first');
  assert.equal(S.strokesAt([a, b], 160, 50)[1].pts.length, 2);
  assert.deepEqual(S.strokesAt([a, b], 250, 50), [a, b]);
  assert.deepEqual(S.strokesAt([a, b], 9999, 50), [a, b]);
  // Always growing, never shrinking.
  let last = 0;
  for (let t = 0; t <= 260; t += 5) {
    const n = S.strokesAt([a, b], t, 50).reduce((k, s) => k + s.pts.length, 0);
    assert.ok(n >= last);
    last = n;
  }
});

test('fitting into a box: centred, inside the margin, line weight scaled; a shared frame keeps a growing signature still', () => {
  const st = [stroke('ballpoint', line(100, 100, 500, 140, 20))];
  const f = S.fitInto(st, 200, 100, 10);
  const b = S.strokesBounds(f);
  // Within a point: the thinnest line the engine draws does not shrink with the scale.
  assert.ok(b.x >= 9 && b.x + b.width <= 191 && b.y >= 9 && b.y + b.height <= 91, JSON.stringify(b));
  close(b.x + b.width / 2, 100, 0.5);
  assert.ok(f[0].k < 1);
  const whole = S.strokesBounds(st);
  const half = [{ ...st[0], pts: st[0].pts.slice(0, 5) }];
  const g1 = S.fitInto(half, 200, 100, 10, whole);
  const g2 = S.fitInto(st, 200, 100, 10, whole);
  assert.deepEqual(g1[0].pts[0], g2[0].pts[0], 'the start does not move as the rest is drawn');
  assert.deepEqual(S.fitInto([], 10, 10), []);
});

test('sample signature: real ink strokes on its 232-point pad, timed like a hand, about two seconds to play', () => {
  const sig = SM.SAMPLE_SIGNATURE;
  assert.ok(sig.length >= 3 && sig.every((s) => s.pen === 'ink' && s.pts.length > 0));
  const b = S.strokesBounds(sig);
  assert.ok(b.x > 0 && b.x + b.width < SM.SAMPLE_PAD.width && b.y > 0 && b.y + b.height < SM.SAMPLE_PAD.height);
  // It sits on its line: the line runs through the ink's lower half.
  assert.ok(b.y + b.height > SM.SAMPLE_PAD.baseline && b.y < SM.SAMPLE_PAD.baseline);
  for (const s of sig) for (let i = 1; i < s.pts.length; i++) assert.ok(s.pts[i][2] >= s.pts[i - 1][2]);
  const ms = S.playLength(sig);
  assert.ok(ms > 1200 && ms < 3000, `${ms} ms`);
  // Ink varies with the timing: not one even width.
  const r = S.layout(sig[0]).r;
  assert.ok(Math.max(...r) / Math.min(...r) > 1.4);
});

// ---------- ratings ----------

test('rating asks: the once-per-launch cap, never while a document is open, each once, and only when StoreKit can', () => {
  const ok = { docOpen: false, askedThisLaunch: false, triggerUsed: false, storeCanAsk: true };
  assert.equal(U.shouldAsk(ok), true);
  assert.equal(U.shouldAsk({ ...ok, docOpen: true }), false);
  assert.equal(U.shouldAsk({ ...ok, askedThisLaunch: true }), false);
  assert.equal(U.shouldAsk({ ...ok, triggerUsed: true }), false);
  assert.equal(U.shouldAsk({ ...ok, storeCanAsk: false }), false);
});

test('rating asks: after a trial starts on the onboarding paywall; Claim after the X; the later day; not on the install day', () => {
  assert.equal(U.purchaseReview({ onboarding: true, isPro: true, inTrial: true }), 'trialStarted');
  assert.equal(U.purchaseReview({ onboarding: true, isPro: true, inTrial: false }), null, 'yearly or lifetime: no ask');
  assert.equal(U.purchaseReview({ onboarding: false, isPro: true, inTrial: true }), null, 'not from the in-app paywall');
  assert.equal(U.purchaseReview({ onboarding: true, isPro: false, inTrial: true }), null);
  assert.equal(U.afterOnboardingPaywall(false), 'claim');
  assert.equal(U.afterOnboardingPaywall(true), 'app');
  assert.equal(U.launchReview(null, '2026-11-03'), 'record');
  assert.equal(U.launchReview('2026-11-03', '2026-11-03'), null);
  assert.equal(U.launchReview('2026-11-03', '2026-11-04'), 'laterDay');
});

test('rating asks: wired where they belong (trial start in the paywall, Claim in the app, first export, first signed document share)', () => {
  const pay = readFileSync(`${ROOT}src/screens/Paywall.tsx`, 'utf8');
  assert.match(pay, /purchaseReview\(\{ onboarding, isPro: true, inTrial: await inFreeTrial\(\) \}\)/);
  const app = readFileSync(`${ROOT}App.tsx`, 'utf8');
  assert.match(app, /afterOnboardingPaywall\(pro\) === 'claim'/);
  assert.match(app, /label=\{t\.app\.claim\}[\s\S]{0,120}maybeRequestReview\('claimFree'\)/);
  assert.match(app, /maybeRequestReviewOnLaunch\(\)/);
  assert.match(readFileSync(`${ROOT}src/screens/Export.tsx`, 'utf8'), /maybeRequestReview\('firstExport'\)/);
  assert.match(readFileSync(`${ROOT}src/screens/Sign.tsx`, 'utf8'), /maybeRequestReview\('firstDocShare'\)/);
  const rev = readFileSync(`${ROOT}src/reviews.ts`, 'utf8');
  assert.match(rev, /shouldAsk\(\{ docOpen: docOpen\(\), askedThisLaunch: false, triggerUsed: used, storeCanAsk \}\)/);
  assert.match(rev, /launchState !== 'idle' \|\| docOpen\(\)/, 'one per launch, never during a document');
});

// ---------- config and copy ----------

test('app.json: identity, placeholders, document types for Open in, add-only Photos, push entitlement plugin last', () => {
  const app = JSON.parse(readFileSync(`${ROOT}app.json`, 'utf8')).expo;
  assert.equal(app.name, 'Signature Maker');
  assert.equal(app.slug, 'signaturemaker');
  assert.equal(app.ios.bundleIdentifier, 'com.bwk.signaturemaker');
  assert.equal(app.version, '1.0.6');
  assert.equal(app.ios.buildNumber, '9', 'build 9');
  assert.equal(JSON.parse(readFileSync(`${ROOT}package.json`, "utf8")).version, app.version);
  assert.equal(app.owner, 'bkdeveloper123');
  assert.equal(app.plugins[app.plugins.length - 1], './plugins/withoutPushEntitlement');
  const types = app.ios.infoPlist.CFBundleDocumentTypes.flatMap((t) => t.LSItemContentTypes);
  assert.ok(types.includes('com.adobe.pdf') && types.includes('public.jpeg') && types.includes('public.png'));
  assert.equal(app.ios.infoPlist.LSSupportsOpeningDocumentsInPlace, false);
  const picker = app.plugins.find((p) => Array.isArray(p) && p[0] === 'expo-image-picker')[1];
  assert.deepEqual([picker.photosPermission, picker.cameraPermission, picker.microphonePermission], [false, false, false]);
  const media = app.plugins.find((p) => Array.isArray(p) && p[0] === 'expo-media-library')[1];
  assert.equal(media.photosPermission, false);
  assert.equal(typeof media.savePhotosPermission, 'string');
  assert.ok(!JSON.stringify(app.ios.infoPlist).match(/Camera|Microphone|Location/));
  const eas = JSON.parse(readFileSync(`${ROOT}eas.json`, 'utf8'));
  assert.equal(eas.cli.appVersionSource, 'local');
  assert.equal(app.extra.eas.projectId, '588561f4-8e20-4bdd-9dfc-742100ee3ce7');
  // The public RevenueCat SDK key (purchases run only when it starts with appl_).
  assert.match(app.extra.revenueCatApiKeyIos, /^appl_/);
  assert.equal(eas.submit.production.ios.ascAppId, '6830028405');
});

function walk(dir, ext) {
  return readdirSync(dir).flatMap((f) => {
    const p = `${dir}/${f}`;
    return statSync(p).isDirectory() ? walk(p, ext) : ext.some((e) => p.endsWith(e)) ? [p] : [];
  });
}

test('copy: no em dashes, banned words or brand names in the app, the website or the store text', () => {
  const files = [...walk(`${ROOT}src`, ['.ts', '.tsx']), `${ROOT}App.tsx`, ...walk(`${ROOT}docs`, ['.html']), `${ROOT}store/metadata.md`];
  for (const f of files) {
    let s = readFileSync(f, 'utf8');
    if (f.endsWith('metadata.md')) s = s.split('\n').slice(3).join('\n'); // the line that names the rule
    // In code, only what people read: string literals and JSX text (not names like Welcome.tsx).
    if (/\.(ts|tsx)$/.test(f)) s = (s.match(/'[^'\n]*'|"[^"\n]*"|`[^`]*`|>[^<>{}]+</g) ?? []).filter((t) => !/^'\.\.?\//.test(t) && !/^'(react|expo|@)/.test(t)).join('\n');
    assert.ok(!s.includes('—'), `em dash in ${f}`);
    for (const w of [/\bunlock/i, /\bpremium\b/i, /\bseamless/i, /\beffortless/i, /\belevate/i, /\bpowerful\b/i, /in seconds/i, /\bwelcome\b/i, /\blet's\b/i, /professional-grade/i, /docusign/i, /\badobe\b(?!\.pdf)/i, /acrobat/i]) {
      const hit = s.replace(/com\.adobe\.pdf/g, '').match(w);
      assert.equal(hit, null, `${w} in ${f}`);
    }
  }
  // The personal address never appears anywhere; the support address is on the support page and in Settings.
  for (const f of [...walk(`${ROOT}src`, ['.ts', '.tsx']), `${ROOT}App.tsx`, ...walk(`${ROOT}docs`, ['.html']), ...walk(`${ROOT}store`, ['.md', '.js']).filter((p) => !p.includes('node_modules')), `${ROOT}README.md`, `${ROOT}NOTES.md`, `${ROOT}CLAUDE.md`])
    assert.ok(!/brianwkershner/i.test(readFileSync(f, 'utf8')), `personal address in ${f}`);
  const support = readFileSync(`${ROOT}docs/support.html`, 'utf8');
  assert.match(support, /mailto:bkdigitalleads@gmail\.com/);
  assert.match(support, /we reply within two business days/);
  assert.match(readFileSync(`${ROOT}src/links.ts`, 'utf8'), /SUPPORT_EMAIL = 'bkdigitalleads@gmail\.com'/);
  assert.match(readFileSync(`${ROOT}src/screens/Settings.tsx`, 'utf8'), /label=\{t\.settings\.emailSupport\}[\s\S]{0,200}SUPPORT_MAIL_URL/);
  assert.match(readFileSync(`${ROOT}src/links.ts`, 'utf8'), /subject=\$\{encodeURIComponent\('Signature Maker support'\)\}/);
  // User-facing strings in screens: no exclamation marks inside quotes.
  for (const f of walk(`${ROOT}src/screens`, ['.tsx'])) {
    const strings = readFileSync(f, 'utf8').match(/'[^'\n]*'|"[^"\n]*"|`[^`\n]*`|>[^<>{}\n]+</g) ?? [];
    for (const t of strings) assert.ok(!/[A-Za-z]!(\s|$|['"`<])/.test(t), `exclamation in ${f}: ${t}`);
  }
});

test('zoom: the page stays centred at 1x, can be pulled around when bigger than the area, and a focal point stays put', () => {
  const area = { width: 361, height: 520 };
  const fit = P.fitRect({ width: 612, height: 792 }, area);
  const one = P.zoomedFrame(fit, area, 1, { x: -500, y: -500 });
  close(one.x, fit.x);
  close(one.y, fit.y);
  close(one.scale, fit.scale);
  const two = P.zoomedFrame(fit, area, 2, { x: -100, y: -100 });
  close(two.width, fit.width * 2);
  close(two.x, -100);
  close(two.y, -100);
  // Never a gap: pulled too far, it stops at the edge.
  const far = P.zoomedFrame(fit, area, 2, { x: 50, y: -9999 });
  close(far.x, 0);
  close(far.y, area.height - fit.height * 2);
  // Zoom is capped.
  assert.equal(P.zoomedFrame(fit, area, 9, { x: 0, y: 0 }).zoom, P.MAX_ZOOM);
  assert.equal(P.zoomedFrame(fit, area, 0.2, { x: 0, y: 0 }).zoom, 1);
  // Zooming around a point keeps that page point under the finger.
  const focal = { x: 200, y: 300 };
  const before = P.viewToDisplay(one, focal.x, focal.y);
  const z = P.zoomAround(one, fit, area, 3, focal);
  const after = P.viewToDisplay(z, focal.x, focal.y);
  close(after.x, before.x);
  close(after.y, before.y);
  // Back to 1x from anywhere: centred again.
  const back = P.zoomAround(z, fit, area, 1, { x: 10, y: 10 });
  close(back.x, fit.x);
  close(back.y, fit.y);
});

// ---------- 1.0.1 build 4: zoom without the jump, stamps in view, remembered sizes ----------

test('zoom: the page is drawn once at the top zoom and only scaled, with no new size for the PDF view', () => {
  assert.ok(P.RENDER_ZOOM >= P.MAX_ZOOM);
  const pv = readFileSync(`${ROOT}src/ui/PageView.tsx`, 'utf8');
  assert.match(pv, /width: rw, height: rh/);
  assert.match(pv, /\{ scale: s \}/);
  assert.match(pv, /pointerEvents="none"/);
  const sign = readFileSync(`${ROOT}src/screens/Sign.tsx`, 'utf8');
  assert.match(sign, /<PageView doc=\{doc\} page=\{page\} width=\{fit\.width\} height=\{fit\.height\} zoom=\{frame\.zoom\} renderZoom=\{RENDER_ZOOM\} \/>/);
});

test('live pinch: kept centred when smaller than the area, no gap when bigger, and capped at MAX_ZOOM', () => {
  const area = { width: 361, height: 520 };
  const fit = P.fitRect({ width: 612, height: 792 }, area);
  const one = P.zoomedFrame(fit, area, 1, { x: 0, y: 0 });
  // Where the live transform puts the frame's top left corner (scaled about the centre).
  const corner = (f, k, c) => ({ x: f.x + c.tx + (f.width * (1 - k)) / 2, y: f.y + c.ty + (f.height * (1 - k)) / 2 });
  // Smaller than the area across (1x, dragged sideways): stays centred across.
  const small = P.clampLive(one, fit, area, 1, 80, 0);
  close(corner(one, 1, small).x, fit.x);
  // Bigger than the area (2x), pulled far down and right: no gap at the top or the left.
  const k2 = 2;
  const big = P.clampLive(one, fit, area, k2, 9999, 9999);
  close(corner(one, k2, big).x, 0);
  close(corner(one, k2, big).y, 0);
  // And pulled far the other way: no gap at the bottom or the right.
  const back = P.clampLive(one, fit, area, k2, -9999, -9999);
  close(corner(one, k2, back).x, area.width - fit.width * 2);
  close(corner(one, k2, back).y, area.height - fit.height * 2);
  // Inside the room it is left alone.
  const free = P.clampLive(one, fit, area, k2, -20, -30);
  const want = corner(one, k2, { tx: -20, ty: -30 });
  assert.ok(want.x <= 0 && want.x >= area.width - fit.width * 2);
  close(free.tx, -20);
  close(free.ty, -30);
  // At MAX_ZOOM, from a frame already at 3x: an over-pinch is treated as MAX_ZOOM.
  const three = P.zoomedFrame(fit, area, 3, { x: -200, y: -300 });
  const kMax = P.MAX_ZOOM / 3;
  const atMax = P.clampLive(three, fit, area, 10, 9999, -9999);
  const same = P.clampLive(three, fit, area, kMax, 9999, -9999);
  close(atMax.tx, same.tx);
  close(atMax.ty, same.ty);
  const c = corner(three, kMax, atMax);
  close(c.x, 0);
  close(c.y, area.height - fit.height * P.MAX_ZOOM);
  // Lifting the fingers settles exactly where the live transform showed the page.
  const settled = P.liveToFrame(three, fit, area, kMax, atMax.tx, atMax.ty);
  close(settled.zoom, P.MAX_ZOOM);
  close(settled.x, c.x);
  close(settled.y, c.y);
  const mid = P.clampLive(one, fit, area, 2.5, -100, -150);
  const m = P.liveToFrame(one, fit, area, 2.5, mid.tx, mid.ty);
  const mc = corner(one, 2.5, mid);
  close(m.x, mc.x);
  close(m.y, mc.y);
});

test('new stamps: smaller defaults; centred on what is on screen; at 1x the old lower-third spot; a second one goes lower', () => {
  const page = { width: 612, height: 792 };
  assert.deepEqual(P.STAMP_WIDTH, { signature: 0.26, initials: 0.1, date: 0.16, text: 0.24 });
  close(P.stampSize(page, 4, 'signature').width, 612 * 0.26);
  // The max-height rule stays for the defaults.
  close(P.stampSize(page, 1, 'signature').height, 79.2);
  close(P.stampSize(page, 1, 'date').height, 792 * 0.04);
  const area = { width: 361, height: 520 };
  const fit = P.fitRect(page, area);
  // At 1x the whole page is on screen and the stamp lands where defaultBox puts it.
  const whole = P.visiblePart(P.zoomedFrame(fit, area, 1, { x: 0, y: 0 }), area, page);
  close(whole.width, 612, 1e-6);
  close(whole.height, 792, 1e-6);
  for (const kind of ['signature', 'initials', 'date', 'text']) {
    const a = P.placeInView(page, whole, 3, kind);
    const d = P.defaultBox(page, 3, kind);
    assert.deepEqual([a.x, a.y, a.width, a.height].map((v) => +v.toFixed(6)), [d.x, d.y, d.width, d.height].map((v) => +v.toFixed(6)), kind);
  }
  // Zoomed to 3x on the bottom left: the visible part is that corner, and the stamp is in its middle.
  const z = P.zoomedFrame(fit, area, 3, { x: 0, y: area.height - fit.height * 3 });
  const vis = P.visiblePart(z, area, page);
  close(vis.x, 0);
  close(vis.y + vis.height, 792, 1e-6);
  close(vis.width, area.width / z.scale);
  const b = P.placeInView(page, vis, 5, 'date');
  close(b.x + b.width / 2, vis.x + vis.width / 2);
  close(b.y + b.height / 2, vis.y + vis.height / 2);
  // Every corner of it is on screen.
  for (const [x, y] of [[b.x, b.y], [b.x + b.width, b.y + b.height]]) {
    const vx = z.x + x * z.scale;
    const vy = z.y + y * z.scale;
    assert.ok(vx >= 0 && vx <= area.width && vy >= 0 && vy <= area.height);
  }
  // Near the page's edge it is kept on the page.
  const edge = P.placeInView(page, { x: 590, y: 770, width: 22, height: 22 }, 3, 'signature');
  assert.ok(edge.x + edge.width <= 612 + 1e-9 && edge.y + edge.height <= 792 + 1e-9);
  // A second one on the spot lands a little lower; one somewhere else does not move it.
  const n = P.nudge(b, [b], page);
  close(n.y, b.y + 23.76);
  close(n.x, b.x);
  assert.equal(P.nudge(b, [{ x: 0, y: 0, width: 10, height: 10 }], page).y, b.y);
  // Nothing of the page on screen: the whole page.
  assert.deepEqual(P.visiblePart({ x: 900, y: 0, width: 100, height: 100, scale: 1 }, area, page), { x: 0, y: 0, width: 612, height: 792 });
});

test('remembered size: a resize sets the next stamp of that kind; bad stored values are dropped', () => {
  const page = { width: 612, height: 792 };
  let w = P.rememberWidth({}, 'signature', 122.4, 612);
  close(w.signature, 0.2);
  w = P.rememberWidth(w, 'date', 61.2, 612);
  close(w.date, 0.1);
  close(w.signature, 0.2);
  // The next signature starts at a fifth of the page, on any page size.
  close(P.placeInView(page, { x: 0, y: 0, width: 612, height: 792 }, 3, 'signature', w.signature).width, 122.4);
  close(P.stampSize({ width: 842, height: 595 }, 3, 'signature', w.signature).width, 168.4);
  // Initials have none yet: the default.
  close(P.stampSize(page, 3, 'initials', w.initials).width, 61.2);
  // Nonsense is ignored.
  assert.equal(P.rememberWidth(w, 'text', 50, 0), w);
  assert.equal(P.rememberWidth(w, 'text', 0, 612), w);
  assert.deepEqual(P.cleanWidths({ signature: 0.2, date: 'x', text: 7, initials: -1, other: 0.3 }), { signature: 0.2 });
  assert.deepEqual(P.cleanWidths(null), {});
  assert.deepEqual(P.cleanWidths('0.2'), {});
  // Stored as one new pref key; older prefs without it still parse.
  const state = readFileSync(`${ROOT}src/state.tsx`, 'utf8');
  assert.match(state, /lastWidth: cleanWidths\(raw\.lastWidth\)/);
  assert.match(state, /lastWidth: \{\} \}/);
  // Set when a resize ends: the corner handle's release and the minus and plus steps.
  const sign = readFileSync(`${ROOT}src/screens/Sign.tsx`, 'utf8');
  assert.match(sign, /s\.mode === 'resize' && s\.last\) remember\(s\.last\)/);
  assert.match(sign, /const step = [\s\S]{0,160}remember\(next\)/);
  assert.match(sign, /prefs\.lastWidth\[kind\]/);
});

test('editing pill: above the selection, below near the top or under Whole page, inside the area, gone off screen', () => {
  const area = { width: 361, height: 520 };
  const pill = { width: 148, height: 52 };
  const a = P.pillSpot({ x: 100, y: 300, width: 120, height: 40 }, area, pill, null);
  close(a.y, 300 - 8 - 52);
  close(a.x + pill.width / 2, 160);
  // Near the top: below, past the handle.
  const b = P.pillSpot({ x: 100, y: 20, width: 120, height: 40 }, area, pill, null);
  close(b.y, 20 + 40 + 11 + 8);
  // Near the right edge: kept inside.
  const c = P.pillSpot({ x: 330, y: 300, width: 60, height: 20 }, area, pill, null);
  close(c.x, area.width - pill.width - 8);
  // Would sit under the Whole page pill: goes below instead.
  const fit = { x: 240, y: 8, width: 113, height: 30 };
  const d = P.pillSpot({ x: 240, y: 70, width: 100, height: 30 }, area, pill, fit);
  close(d.y, 70 + 30 + 11 + 8);
  // With room above and clear of it: above as usual.
  close(P.pillSpot({ x: 240, y: 100, width: 100, height: 30 }, area, pill, fit).y, 40);
  assert.equal(P.pillSpot({ x: 400, y: 100, width: 50, height: 20 }, area, pill, null), null);
  // The bottom bar is the pager and a full Done signing: the three buttons are only in the pill.
  const sign = readFileSync(`${ROOT}src/screens/Sign.tsx`, 'utf8');
  const bar = sign.slice(sign.indexOf('styles.doneRow'), sign.indexOf('label={t.sign.doneSigning}'));
  assert.ok(bar.length > 0);
  assert.ok(!/minus|plus|trash/.test(bar), 'editing buttons in the bottom bar');
  const pillSrc = sign.slice(sign.indexOf('function EditPill'), sign.indexOf('function Tool'));
  for (const label of ['t.sign.smaller[p.kind]', 't.sign.bigger[p.kind]', 't.sign.removeSelected[p.kind]']) assert.ok(pillSrc.includes(label), label);
  assert.match(sign, /sel && sel\.page === page && !live \? <EditPill/);
});

// ---------- languages: English, German, French, Spanish, Italian ----------

const I = await import('../src/i18n.ts');
const FMT = await import('../src/format.ts');

/** Sample arguments for every function in the dictionary, by its path. A new function needs a line here. */
const SAMPLES = {
  'common.withPro': [['Marker']],
  'common.pageOf': [[2, 5]],
  'app.openOther': [['Lease.pdf']],
  'create.inFont': [['Jordan Ellis', 'Great Vibes']],
  'pad.strokes': [[1, '1'], [3, '3']],
  'pens.a11y': [['Ink']],
  'library.card': [['Jordan, blue ink', true, true], ['Jordan', false, false]],
  'library.deleteTitle': [['Jordan']],
  'export.pixels': [['1,320', '402']],
  'export.shareAs': [['Transparent PNG']],
  'export.preview': [['Jordan', 'PNG']],
  'documents.row': [['Nov 3', 1, '1'], ['Nov 3', 4, '4']],
  'documents.openNamed': [['Lease signed.pdf']],
  'documents.shareNamed': [['Lease signed.pdf']],
  'documents.removeNamed': [['Lease signed.pdf']],
  'documents.removeTitle': [['Lease signed.pdf']],
  'sign.pageCount': [[2, 5]],
  'sign.pickDefault': [['Jordan']],
  'sign.placedDate': [['Nov 3, 2026']],
  'sign.placedText': [['Jordan Ellis']],
  'signed.body': [['Lease signed.pdf']],
  'signed.thumb': [[2, 'Lease signed.pdf']],
  'settings.writeTo': [['bkdigitalleads@gmail.com']],
  'settings.version': [['1.0.4 (7)']],
  'settings.counts': [[1, 1, '1', '1'], [3, 12, '3', '12']],
  'paywall.withTrial': [['Sign every document.', '3 days free']],
  'paywall.perWeek': [['$4.99']],
  'paywall.perYear': [['$19.99', '$0.38 a week'], ['$19.99', null]],
  'paywall.once': [['$39.99']],
  'paywall.trialThen': [['3 days free', '$4.99']],
  'offer.period': [[1, 'day'], [3, 'day'], [1, 'week'], [2, 'month'], [1, 'year']],
  'offer.free': [['3 days']],
  'offer.yearly': [['$19.99']],
  'offer.weekly': [['$4.99', '3 days'], ['$4.99', null]],
  'offer.lifetime': [['$39.99']],
  'welcome.needA11y': [['Both', 'Start by making the signature']],
  'welcome.trialTitle': [['3 days']],
  'welcome.trialLine': [['$4.99 a week']],
  'welcome.after': [['3 days']],
  'welcome.afterSub': [['$4.99 a week']],
  'errors.fontMissing': [['Great Vibes']],
};

/** Every string a dictionary can show: plain strings, and each function's output for its samples. */
function rendered(dict, path = '') {
  const out = [];
  for (const [k, v] of Object.entries(dict)) {
    const p = path ? `${path}.${k}` : k;
    if (typeof v === 'string') out.push([p, v]);
    else if (typeof v === 'function') {
      assert.ok(SAMPLES[p], `no sample arguments for ${p}`);
      for (const args of SAMPLES[p]) out.push([p, v(...args)]);
    } else out.push(...rendered(v, p));
  }
  return out;
}

/** The shape of a dictionary: every key, with arrays by length and functions by kind. */
function shape(v) {
  if (typeof v === 'function') return 'fn';
  if (typeof v === 'string') return 'str';
  if (Array.isArray(v)) return v.map(shape);
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k])]));
}

test('languages: German, French, Spanish and Italian have every string English has, and nothing else', () => {
  assert.deepEqual(I.LANGUAGES, ['en', 'de', 'fr', 'es', 'it']);
  const en = shape(I.DICTIONARIES.en);
  for (const lang of I.LANGUAGES) assert.deepEqual(shape(I.DICTIONARIES[lang]), en, lang);
});

test('languages: every string in every language is plain copy (no em dashes, banned words, exclamations or holes)', () => {
  const banned = [/\bunlock/i, /\bpremium\b/i, /\bseamless/i, /\beffortless/i, /\belevate/i, /\bpowerful\b/i, /in seconds/i, /\bwelcome\b/i, /\blet's\b/i, /professional-grade/i, /docusign/i, /\badobe\b/i, /acrobat/i];
  for (const lang of I.LANGUAGES) {
    for (const [p, s] of rendered(I.DICTIONARIES[lang])) {
      assert.ok(typeof s === 'string' && s.trim().length > 0, `${lang} ${p} is empty`);
      assert.ok(!s.includes('—'), `em dash in ${lang} ${p}`);
      assert.ok(!s.includes('!'), `exclamation in ${lang} ${p}: ${s}`);
      assert.ok(!/\bundefined\b|\bnull\b|\bNaN\b|\[object/.test(s), `hole in ${lang} ${p}: ${s}`);
      for (const w of banned) assert.equal(s.match(w), null, `${w} in ${lang} ${p}`);
    }
  }
  // German says du throughout: no formal Sie, Ihnen or Ihr in the middle of a sentence.
  for (const [p, s] of rendered(I.DICTIONARIES.de)) assert.ok(!/[^.?:]\s(Sie|Ihnen|Ihre?[mnrs]?)\b/.test(s), `formal address in de ${p}: ${s}`);
  // The legal line keeps its two parts in every language: makes an image and places it; verifies and certifies nothing.
  const legal = { en: [/image/, /does not verify identity or certify/], de: [/Bild/, /prüft keine Identität und beglaubigt keine/], fr: [/image/, /ne vérifie pas l’identité et ne certifie pas/], es: [/imagen/, /No verifica la identidad ni certifica/], it: [/immagine/, /Non verifica l’identità e non certifica/] };
  for (const lang of I.LANGUAGES) for (const r of legal[lang]) assert.match(I.DICTIONARIES[lang].settings.legal, r, lang);
});

test('languages: the subscription disclosure keeps every price, the trial and the 24 hours in every language; Terms and Privacy stay linked', () => {
  const prices = { weekly: '4,99 €', yearly: '19,99 €', lifetime: '39,99 €' };
  try {
    for (const lang of I.LANGUAGES) {
      I.setLocale([lang]);
      const len = O.trialLength({ price: 0, periodNumberOfUnits: 3, periodUnit: 'DAY' });
      const d = O.disclosureText({ ...prices, trialLength: len });
      for (const p of Object.values(prices)) assert.ok(d.includes(p), `${lang} misses ${p}`);
      assert.ok(d.includes(len), `${lang} misses the trial length`);
      assert.match(d, /24/, `${lang} misses the 24 hours`);
      assert.ok(d.includes(lang === 'fr' ? 'identifiant Apple' : lang === 'en' ? 'Apple ID' : lang === 'de' ? 'Apple-ID' : lang === 'es' ? 'ID de Apple' : 'ID Apple'), `${lang} misses the Apple ID`);
      // Without a trial, no trial words; with no prices, the general line and the billing line.
      assert.ok(!O.disclosureText({ ...prices }).includes(len), `${lang} trial without a trial`);
      assert.match(O.disclosureText({}), /24/);
      assert.equal(O.planTitle('LIFETIME'), I.DICTIONARIES[lang].paywall.lifetime);
    }
  } finally {
    I.setLocale(['en-US']);
  }
  const pay = readFileSync(`${ROOT}src/screens/Paywall.tsx`, 'utf8');
  assert.match(pay, /Linking\.openURL\(TERMS_URL\)[\s\S]{0,200}\{t\.paywall\.terms\}/);
  assert.match(pay, /Linking\.openURL\(privacyUrl\)[\s\S]{0,200}\{t\.paywall\.privacy\}/);
  // Prices on the paywall are StoreKit's own strings (priceString), never a number formatted by the app, except the yearly per-week line.
  assert.equal((pay.match(/money\(/g) ?? []).length, 1);
  assert.match(pay, /disclosureText\(\{\s*weekly: weeklyPkg\?\.product\.priceString,\s*yearly: yearlyPkg\?\.product\.priceString,\s*lifetime: lifetimePkg\?\.product\.priceString/);
});

test('languages: the phone’s first language the app has wins, English otherwise; words, dates and numbers follow', () => {
  assert.equal(I.pickLanguage(['de-AT']), 'de');
  assert.equal(I.pickLanguage(['ja-JP', 'fr-CA', 'en-US']), 'fr');
  assert.equal(I.pickLanguage(['es-419']), 'es');
  assert.equal(I.pickLanguage(['it_IT']), 'it');
  assert.equal(I.pickLanguage(['pt-BR', 'nl-NL']), 'en');
  assert.equal(I.pickLanguage([]), 'en');
  assert.equal(I.pickLanguage([null, undefined, 'DE']), 'de');
  try {
    assert.equal(I.setLocale(['de-DE', 'en-US']), 'de');
    assert.equal(I.language(), 'de');
    assert.equal(I.t.tabs.settings, 'Einstellungen');
    // Module-level lists read their words when used, so they follow too.
    assert.equal(L.INKS.find((i) => i.id === 'blue').label, 'Blau');
    assert.equal(S.PENS.find((p) => p.id === 'fountain').label, 'Füller');
    assert.equal(L.suggestName({ kind: 'drawn', strokes: [] }, 'blue', []), 'Unterschrift, blaue Tinte');
    assert.equal(O.trialLength({ price: 0, periodNumberOfUnits: 3, periodUnit: 'DAY' }), '3 Tage');
    assert.equal(O.trialLabelFrom({ price: 0, periodNumberOfUnits: 1, periodUnit: 'WEEK' }, true), '1 Woche kostenlos');
    assert.equal(P.shortDate(Date.UTC(2026, 10, 3, 17)), '3. Nov. 2026');
    assert.equal(FMT.num(1320), '1.320');
    assert.equal(FMT.money(0.38, 'EUR'), '0,38\u00a0€');
    I.setLocale(['fr-FR']);
    assert.equal(I.t.common.close, 'Fermer');
    assert.equal(P.shortDate(Date.UTC(2026, 10, 3, 17)), '3 nov. 2026');
    assert.equal(O.trialLabelFrom({ price: 0, periodNumberOfUnits: 3, periodUnit: 'DAY' }, true), 'essai gratuit de 3 jours');
    // A language the app does not have: English words, the phone's own date format.
    assert.equal(I.setLocale(['en-GB']), 'en');
    assert.equal(P.shortDate(Date.UTC(2026, 10, 3, 17)), '3 Nov 2026');
    assert.equal(I.setLocale(['pt-BR']), 'en');
    assert.equal(I.t.tabs.settings, 'Settings');
  } finally {
    I.setLocale(['en-US']);
  }
  assert.equal(L.suggestName({ kind: 'drawn', strokes: [] }, 'blue', []), 'Signature, blue ink');
  assert.equal(P.shortDate(Date.UTC(2026, 10, 3, 17)), 'Nov 3, 2026');
});

test('languages: read once at startup before the app loads, declared to iOS, the Photos prompt translated, nothing left in English in the screens', () => {
  const index = readFileSync(`${ROOT}index.ts`, 'utf8');
  assert.ok(index.indexOf("require('./src/locale')") < index.indexOf("require('./App')"), 'the language is set before App loads');
  assert.match(readFileSync(`${ROOT}src/locale.ts`, 'utf8'), /setLocale\(getLocales\(\)\.map\(\(l\) => l\.languageTag\)\)/);
  const app = JSON.parse(readFileSync(`${ROOT}app.json`, 'utf8')).expo;
  const loc = app.plugins.find((p) => Array.isArray(p) && p[0] === 'expo-localization');
  assert.ok(loc, 'expo-localization plugin');
  assert.deepEqual(loc[1].supportedLocales.ios, ['en', 'de', 'fr', 'es', 'it']);
  assert.equal(app.plugins[app.plugins.length - 1], './plugins/withoutPushEntitlement');
  assert.deepEqual(Object.keys(app.locales).sort(), ['de', 'es', 'fr', 'it']);
  for (const [lang, file] of Object.entries(app.locales)) {
    const strings = JSON.parse(readFileSync(`${ROOT}${file}`, 'utf8')).ios;
    assert.equal(strings.CFBundleDisplayName, 'Signature Maker', lang);
    assert.ok(strings.NSPhotoLibraryAddUsageDescription.length > 20, lang);
    assert.ok(!/—|!/.test(JSON.stringify(strings)), lang);
  }
  // No alert, toast, label or hint in the app's screens is a literal any more: they all come from the dictionary.
  for (const f of [...walk(`${ROOT}src/screens`, ['.tsx']), ...walk(`${ROOT}src/ui`, ['.tsx']), `${ROOT}App.tsx`]) {
    const src = readFileSync(f, 'utf8');
    assert.equal(src.match(/Alert\.(alert|prompt)\(['`]|say\('|(label|hint|placeholder|title|button|accessibilityLabel|accessibilityHint)="[A-Za-z][a-z]/g), null, f);
  }
});

// ---------- 1.0.4: seven more English listings for the U.S. App Store ----------

test('store listings: the seven new English listings keep the length, no-repeat, product-name and phrase rules', () => {
  const md = readFileSync(`${ROOT}store/metadata.md`, 'utf8');
  const section = md.slice(md.indexOf('## Seven more English listings'), md.indexOf('## Promotional text'));
  const NEW = ['ar-SA', 'ko', 'pt-BR', 'ru', 'vi', 'zh-Hans', 'zh-Hant'];
  const rows = {};
  for (const line of section.split('\n')) {
    const cells = line.split('|').map((c) => c.trim());
    if (NEW.includes(cells[1])) rows[cells[1]] = { name: cells[2], subtitle: cells[3], keywords: cells[4], lengths: cells[5] };
  }
  assert.deepEqual(Object.keys(rows).sort(), [...NEW].sort());

  const words = (s) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  // A plural or singular counts as the same word ("contracts" and "contract", "leases" and "lease").
  const stem = (w) => w.replace(/ies$/, 'y').replace(/(ch|sh|x|ss)es$/, '$1').replace(/s$/, '');
  const notDone = ['scan', 'scanner', 'camera', 'cloud', 'send', 'verify', 'verified', 'legally', 'binding', 'certified', 'certify', 'now'];
  const brands = ['docusign', 'adobe', 'acrobat', 'signnow', 'pdffiller', 'hellosign', 'dropbox', 'pandadoc', 'signeasy', 'docuseal', 'smallpdf', 'ilovepdf', 'foxit', 'nitro', 'jotform', 'yousign', 'zoho', 'signwell', 'boldsign', 'scrivener'];

  for (const [loc, r] of Object.entries(rows)) {
    assert.ok(r.name.length <= 30, `${loc} name is ${r.name.length} characters`);
    assert.ok(r.subtitle.length <= 30, `${loc} subtitle is ${r.subtitle.length} characters`);
    assert.ok(Buffer.byteLength(r.keywords, 'utf8') <= 100, `${loc} keywords are ${Buffer.byteLength(r.keywords)} bytes`);
    assert.ok(!/\s/.test(r.keywords), `${loc} keywords have a space`);
    const kws = r.keywords.split(',');
    assert.ok(kws.every((k) => /^[a-z0-9]+$/.test(k)), `${loc} has an empty or odd keyword`);
    // The lengths column says what the fields are.
    assert.equal(r.lengths, `${r.name.length} / ${r.subtitle.length} / ${Buffer.byteLength(r.keywords)}`, `${loc} lengths column`);
    // No word twice anywhere in the listing, counting plurals.
    const all = [...words(r.name), ...words(r.subtitle), ...kws];
    const seen = new Map();
    for (const w of all) {
      const s = stem(w);
      assert.ok(!seen.has(s), `${loc} repeats "${w}" (already "${seen.get(s)}")`);
      seen.set(s, w);
    }
    for (const w of all) {
      assert.ok(!notDone.includes(w), `${loc} uses "${w}", which the app does not do`);
      assert.ok(!brands.some((b) => w.includes(b)), `${loc} uses a product name: ${w}`);
    }
    const text = `${r.name} ${r.subtitle}`.toLowerCase();
    assert.ok(!/fill\s*(and|&)\s*sign/.test(text), `${loc} has "fill and sign"`);
    // No new listing leads with a phrase close to a product name (pdfFiller).
    assert.ok(!/pdf\s*filler/.test(text), `${loc} has "pdf filler" in its name or subtitle`);
    assert.ok(!/—/.test(`${r.name}${r.subtitle}${r.keywords}`), `${loc} has an em dash`);
  }

  // English (U.S.) and Spanish (Mexico): names and subtitles as they were; the 1.0.4 keyword fields
  // ("now" became "app" in both, and "word" became "lease" in English (U.S.)).
  const EN = { name: 'Electronic Signature Creator', subtitle: 'Sign Documents & PDF Maker', keywords: 'esign,e,fill,form,filler,signer,editor,generator,app,draw,initials,contract,autograph,png,doc,lease' };
  const MX = { name: 'Signature Maker: Sign PDF Docs', subtitle: 'eSign, Fill Forms & PDF Filler', keywords: 'editor,signer,document,electronic,creator,generator,form,e,app,contract,handwritten,stamp,digital' };
  assert.ok(md.includes(`## Name (28/30)\n${EN.name}\n`));
  assert.ok(md.includes(`## Subtitle (26/30)\n${EN.subtitle}\n`));
  assert.ok(md.includes(`## Keywords, English (U.S.) (${Buffer.byteLength(EN.keywords)}/100)\n${EN.keywords}\n`));
  assert.ok(md.includes(`Name (30/30): ${MX.name}\n`));
  assert.ok(md.includes(`Subtitle (30/30): ${MX.subtitle}\n`));
  assert.ok(md.includes(`Keywords (${Buffer.byteLength(MX.keywords)}/100), new in 1.0.4:\n${MX.keywords}\n`));
  for (const [loc, r] of [['en-US', EN], ['es-MX', MX]]) {
    assert.ok(Buffer.byteLength(r.keywords) <= 100 && !/\s/.test(r.keywords), `${loc} keywords`);
    const kws = r.keywords.split(',');
    assert.ok(!kws.includes('now') && !kws.includes('word'), `${loc} still has now or word`);
    assert.ok(kws.includes('app'), `${loc} has no app`);
    for (const w of [...words(r.name), ...words(r.subtitle), ...kws]) assert.ok(!brands.some((b) => w.includes(b)), `${loc} uses a product name: ${w}`);
  }
  // English (U.S.) meets the same no-repeat rule as the new listings. (Spanish (Mexico) has kept
  // "form" next to its subtitle's "Forms" since 1.0.2; only "now" changed there, as briefed.)
  const enSeen = new Set();
  for (const w of [...words(EN.name), ...words(EN.subtitle), ...EN.keywords.split(',')]) {
    assert.ok(!enSeen.has(stem(w)), `en-US repeats "${w}"`);
    enSeen.add(stem(w));
  }

  // Every target phrase sits whole in some name or subtitle, inside one piece between commas, colons and "&".
  const fields = {
    'en-US': ['Electronic Signature Creator', 'Sign Documents & PDF Maker'],
    'es-MX': ['Signature Maker: Sign PDF Docs', 'eSign, Fill Forms & PDF Filler'],
    ...Object.fromEntries(Object.entries(rows).map(([l, r]) => [l, [r.name, r.subtitle]])),
  };
  const holds = (field, phrase) => field.split(/[,:&]/).some((piece) => ` ${words(piece).join(' ')} `.includes(` ${phrase} `));
  const table = section.slice(section.indexOf('| Phrase |'));
  const PHRASES = ['esign', 'sign documents', 'signature maker', 'pdf filler', 'signature', 'e sign', 'form filler', 'document sign', 'electronic signature', 'document signer', 'sign app', 'signature creator', 'pdf signer', 'sign pdf', 'signature generator', 'pdf sign', 'e signature', 'signature app'];
  for (const phrase of PHRASES) {
    const inName = Object.keys(fields).filter((l) => holds(fields[l][0], phrase));
    const inSub = Object.keys(fields).filter((l) => holds(fields[l][1], phrase));
    assert.ok(inName.length + inSub.length > 0, `"${phrase}" forms in no listing`);
    // The coverage table in store/metadata.md says the same.
    const row = table.split('\n').find((line) => line.startsWith(`| ${phrase} |`));
    assert.ok(row, `no coverage row for "${phrase}"`);
    const [, , , name, sub] = row.split('|').map((c) => c.trim());
    const list = (c) => (c ? c.split(',').map((x) => x.trim()).sort() : []);
    assert.deepEqual(list(name), [...inName].sort(), `name column for "${phrase}"`);
    assert.deepEqual(list(sub), [...inSub].sort(), `subtitle column for "${phrase}"`);
  }
});
