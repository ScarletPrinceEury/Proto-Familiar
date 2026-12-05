// measure_image: a picture's shape as numbers and a text grid (image-raster.js).
//
// A Familiar on a connection that can't see pictures asked for a way to
// measure one: where the shape's edges are and how it runs row by row, so it
// can fit an outline. These pin the measuring (synthetic pixels, no files),
// the decode through sharp, and the tool through executeToolCall with a real
// picture on disk and in the media store.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const {
  rasterize, foregroundMask, formatRaster, parseShape, paletteOf, otsuThreshold, clampColumns,
  measureImage, MAX_ROWS, DEFAULT_COLUMNS,
} = await import('../src/vision/image-raster.js');
const { BUILTIN_TOOLS, executeToolCall, composeActiveTools } = await import('../cerebellum.js');
const { TOOL_MODULES, selectModules } = await import('../tool-surfacing.js');
const { saveAsset, deleteAsset } = await import('../src/vision/media.js');
const { REPO_ROOT } = await import('../repo-root.js');

// ── synthetic pictures ──────────────────────────────────────────────

function canvas(w, h, rgba = [0, 0, 0, 0]) {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set(rgba, i * 4);
  return { width: w, height: h, channels: 4, data };
}
function fill(px, x0, y0, x1, y1, rgba) {
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) px.data.set(rgba, (y * px.width + x) * 4);
  return px;
}
const png = (px) => sharp(Buffer.from(px.data), { raw: { width: px.width, height: px.height, channels: 4 } }).png().toBuffer();
const RED = [220, 30, 30, 255], MAGENTA = [255, 0, 255, 255], BLUE = [20, 20, 200, 255];
const WHITE = [255, 255, 255, 255], BLACK = [0, 0, 0, 255];

// A 64×32 see-through picture with a 16×8 red block at x 8–23, y 4–11.
const block = () => fill(canvas(64, 32), 8, 4, 23, 11, RED);

const edgesOf = (text) => {
  const m = /Edges of the shape: x (\d+)–(\d+), y (\d+)–(\d+)/.exec(text);
  assert.ok(m, `no edges line in:\n${text}`);
  return m.slice(1).map(Number);
};
const near = (got, want, tol, what) => assert.ok(Math.abs(got - want) <= tol, `${what}: ${got} not within ${tol} of ${want}`);

// ── the measuring ───────────────────────────────────────────────────

test('a see-through picture: the shape is everything that is not see-through', () => {
  const r = rasterize(block(), { columns: 16 });
  assert.equal(r.basis, 'transparency');
  assert.equal(r.columns, 16);
  assert.equal(r.rows, 8);
  assert.equal(r.cellPx, 4);
  assert.deepEqual(r.bbox, { x0: 8, y0: 4, x1: 23, y1: 11 });
  assert.equal(r.grid[0], ' '.repeat(16));
  assert.equal(r.grid[1], '  ####          ');
  assert.equal(r.grid[2], '  ####          ');
  assert.deepEqual(r.runs[1], [[2, 5]]);
  assert.deepEqual(r.runs[3], []);
  assert.equal(r.share, (16 * 8) / (64 * 32));
});

test('no transparency: the background is the colour along the border', () => {
  const px = fill(canvas(64, 32, WHITE), 8, 4, 23, 11, BLACK);
  const r = rasterize(px, { columns: 16 });
  assert.equal(r.basis, 'colour');
  assert.deepEqual(r.background, [255, 255, 255]);
  assert.deepEqual(r.bbox, { x0: 8, y0: 4, x1: 23, y1: 11 });
});

test('a picked colour measures only the bits in that colour', () => {
  const px = fill(fill(canvas(64, 32, WHITE), 4, 4, 11, 27, MAGENTA), 40, 10, 59, 20, BLUE);
  for (const pick of ['#ff00ff', 'FF00FF', '#f0f']) {
    const r = rasterize(px, { columns: 16, shape: parseShape(pick) });
    assert.equal(r.basis, 'match');
    assert.deepEqual(r.bbox, { x0: 4, y0: 4, x1: 11, y1: 27 }, pick);
  }
  const none = rasterize(px, { columns: 16, shape: parseShape('#00ff00') });
  assert.equal(none.bbox, null);
  assert.match(formatRaster(none), /Nothing in it is close to #00ff00/);
});

test('dark and light split the visible pixels', () => {
  const px = fill(canvas(64, 32, WHITE), 8, 4, 23, 11, BLACK);
  assert.deepEqual(rasterize(px, { columns: 16, shape: { kind: 'dark' } }).bbox, { x0: 8, y0: 4, x1: 23, y1: 11 });
  const light = rasterize(px, { columns: 16, shape: { kind: 'light' } });
  assert.deepEqual(light.bbox, { x0: 0, y0: 0, x1: 63, y1: 31 });
  // See-through pixels are never dark or light: next to them a dark block is dark.
  const onClear = fill(fill(canvas(64, 32), 8, 4, 23, 11, BLACK), 40, 4, 55, 11, WHITE);
  assert.deepEqual(rasterize(onClear, { columns: 16, shape: { kind: 'dark' } }).bbox, { x0: 8, y0: 4, x1: 23, y1: 11 });
  // One brightness all over has no darker part, and says so.
  const flat = rasterize(block(), { columns: 16, shape: { kind: 'dark' } });
  assert.equal(flat.bbox, null);
  assert.match(formatRaster(flat), /all about the same brightness/);
});

test('parseShape: the four kinds, and anything else is a plain error', () => {
  assert.deepEqual(parseShape(undefined), { kind: 'auto' });
  assert.deepEqual(parseShape('  '), { kind: 'auto' });
  assert.deepEqual(parseShape('Dark'), { kind: 'dark' });
  assert.deepEqual(parseShape('#e81ce8'), { kind: 'colour', rgb: [232, 28, 232] });
  assert.match(parseShape('purple').error, /"auto", "dark", "light", or a colour/);
});

test('the main colours come biggest first and ignore see-through pixels', () => {
  const px = fill(fill(canvas(40, 10), 0, 0, 29, 9, BLUE), 30, 0, 39, 4, MAGENTA);
  const p = paletteOf(px);
  assert.deepEqual(p.map(c => c.hex), ['#1414c8', '#ff00ff']);
  assert.equal(p[0].share, 300 / 350);
  assert.deepEqual(paletteOf(canvas(4, 4)), []);
});

test('foregroundMask: an all-one-colour picture has no shape', () => {
  const m = foregroundMask(canvas(8, 8, WHITE));
  assert.equal(m.mask.reduce((a, b) => a + b, 0), 0);
  const r = rasterize(canvas(8, 8, WHITE), { columns: 16 });
  assert.equal(r.bbox, null);
  assert.match(formatRaster(r), /I found no shape in it/);
});

test('otsuThreshold splits two clusters between them', () => {
  const h = new Array(256).fill(0);
  h[20] = 500; h[30] = 300; h[200] = 400; h[220] = 200;
  const t = otsuThreshold(h);
  assert.ok(t >= 30 && t < 200, `threshold ${t}`);
});

test('clampColumns keeps the grid between 16 and 120 wide', () => {
  assert.equal(clampColumns(undefined), DEFAULT_COLUMNS);
  assert.equal(clampColumns('x'), DEFAULT_COLUMNS);
  assert.equal(clampColumns(5), 16);
  assert.equal(clampColumns(500), 120);
  assert.equal(clampColumns(80.4), 80);
});

test('a very tall picture gets wider cells instead of endless rows', () => {
  const r = rasterize(fill(canvas(16, 2000), 0, 0, 15, 1999, RED), { columns: 16 });
  assert.equal(r.rows, MAX_ROWS);
  assert.equal(r.cellPx, 2000 / MAX_ROWS);
  assert.equal(r.columns, 2);
});

test('formatRaster: numbers map back onto the whole picture through a crop and a smaller copy', () => {
  const r = rasterize(block(), { columns: 16 });
  const text = formatRaster(r, { runs: true, frame: { scale: 2, offsetX: 100, offsetY: 50, fullWidth: 500, fullHeight: 400, cropped: true } });
  assert.match(text, /^Picture: 500×400 px\. I measured just the part from x 100, y 50 \(128×64 px\)/);
  assert.deepEqual(edgesOf(text), [116, 147, 58, 73]);
  assert.match(text, /off by about 2 px/);
  assert.match(text, /Each cell is a 8×8 px square/);
  assert.match(text, /Column c starts at x 100 \+ c×8, row n at y 50 \+ n×8/);
  // Ruler, then rows framed in | so trailing spaces show.
  assert.match(text, /\n {3}0         1     \n {3}0123456789012345\n0 \| {16}\|\n1 \| {2}#### {10}\|/);
  // Runs: only rows with something in them.
  assert.match(text, /row 1: 2–5\nrow 2: 2–5$/);
  assert.doesNotMatch(text, /row 0:/);
});

test('formatRaster without runs leaves the row list out', () => {
  assert.doesNotMatch(formatRaster(rasterize(block(), { columns: 16 })), /Filled stretches/);
});

// ── decoding (real sharp) ───────────────────────────────────────────

// 2000×1000, see-through, an opaque block at x 400–1199, y 200–599.
const bigPicture = () => png(fill(canvas(2000, 1000), 400, 200, 1199, 599, RED));

test('measureImage: a big picture is measured on a smaller copy, numbers in its own pixels', async () => {
  const r = await measureImage(await bigPicture(), { columns: 64 });
  assert.equal(r.ok, true, r.error);
  assert.match(r.text, /^Picture: 2000×1000 px\./);
  const [x0, x1, y0, y1] = edgesOf(r.text);
  near(x0, 400, 4, 'left'); near(x1, 1199, 4, 'right'); near(y0, 200, 4, 'top'); near(y1, 599, 4, 'bottom');
  assert.equal(r.result.columns, 64);
  assert.equal(r.result.rows, 32);
  // Shrinking blends edges but never makes up colours that aren't there.
  assert.deepEqual(r.result.palette.map(p => p.hex), ['#dc1e1e']);
});

test('measureImage: a crop measures just that part, still in whole-picture pixels', async () => {
  const r = await measureImage(await bigPicture(), { columns: 64, crop: { x: 300, y: 100, width: 1000, height: 600 } });
  assert.equal(r.ok, true, r.error);
  assert.match(r.text, /I measured just the part from x 300, y 100 \(1000×600 px\)/);
  const [x0, x1, y0, y1] = edgesOf(r.text);
  near(x0, 400, 2, 'left'); near(x1, 1199, 2, 'right'); near(y0, 200, 2, 'top'); near(y1, 599, 2, 'bottom');
});

test('measureImage: a small picture is never blown up', async () => {
  const r = await measureImage(await png(block()), { columns: 16 });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(edgesOf(r.text), [8, 23, 4, 11]);
  assert.doesNotMatch(r.text, /smaller copy/);
});

test('measureImage fails in words, never by throwing', async () => {
  assert.match((await measureImage(Buffer.from('not a picture at all'))).error, /didn't decode as a picture/);
  assert.match((await measureImage(Buffer.alloc(0))).error, /empty/);
  assert.match((await measureImage(await png(block()), { shape: 'purple' })).error, /"auto", "dark", "light"/);
  assert.match((await measureImage(await png(block()), { crop: { x: 'a' } })).error, /x, y, width and height/);
  const noLib = await measureImage(await png(block()), { loadConverter: async () => null });
  assert.match(noLib.error, /sharp\) isn't installed/);
});

// ── the tool, end to end ────────────────────────────────────────────

const tmpRel = path.join('logs', `.measure-image-test-${process.pid}.png`);
const savedIds = [];
after(async () => {
  await fsp.rm(path.join(REPO_ROOT, tmpRel), { force: true });
  for (const id of savedIds) await deleteAsset(id).catch(() => {});
});
const run = (args, ctx = {}) => executeToolCall('measure_image', JSON.stringify(args), ctx);

test('measure_image by path: a picture in my folder, through the real executor', async () => {
  await fsp.mkdir(path.join(REPO_ROOT, 'logs'), { recursive: true });
  await fsp.writeFile(path.join(REPO_ROOT, tmpRel), await png(block()));
  const out = await run({ path: tmpRel.split(path.sep).join('/'), columns: 16, runs: true });
  assert.ok(out.startsWith(tmpRel), out.slice(0, 200));
  assert.deepEqual(edgesOf(out), [8, 23, 4, 11]);
  assert.match(out, /row 1: 2–5/);

  const red = await run({ path: tmpRel, columns: 16, shape: '#dc1e1e' });
  assert.match(red, /The shape = the parts close to #dc1e1e\./);
});

test('measure_image by path: the same fence as read_file', async () => {
  assert.match(await run({ path: tmpRel }, { wardPrivate: false }), /Someone else is here/);
  assert.match(await run({ path: 'docs/architecture.md' }), /doesn't look like a picture/);
  assert.match(await run({ path: 'public/no-such-picture.png' }), /couldn't open that: no such file/);
  assert.match(await run({ path: '../outside.png' }), /outside my own folder/);
  assert.match(await run({}), /I need a picture to measure/);
});

test('measure_image by image id: a stored picture, gated like view_image', async () => {
  const saved = await saveAsset({ buffer: await png(block()), mime: 'image/png', label: 'measure test block' });
  assert.ok(saved.id, JSON.stringify(saved));
  savedIds.push(saved.id);
  const out = await run({ id: saved.slugs?.[0] ?? saved.id, columns: 16 });
  assert.deepEqual(edgesOf(out), [8, 23, 4, 11]);
  const gated = await run({ id: saved.id }, { discord: true, wardPrivate: false, audiences: ['some-circle'] });
  assert.match(gated, /isn't mine to look at on this turn/);
  assert.match(await run({ id: 'img-nope-zz' }), /don't have an image with id img-nope-zz/);
});

test('measure_image is mine to find: first-person, in the media module, not tied to seeing', () => {
  const tool = BUILTIN_TOOLS.find(t => t.function.name === 'measure_image');
  assert.ok(tool, 'measure_image is a builtin tool');
  assert.match(tool.function.description, /^I use this/);
  assert.equal(TOOL_MODULES.measure_image, 'media');
  for (const text of ['can you trace the outline of the logo?', 'what does FamSymbol06.png look like', 'measure the shape for me']) {
    assert.ok(selectModules({ turnText: text }).has('media'), text);
  }
  // Offered whenever media is surfaced, including on a turn that can't see pictures.
  const names = composeActiveTools([], {}, { modules: new Set(['media']), visionCapable: false }).map(t => t.function.name);
  assert.ok(names.includes('measure_image'));
  assert.ok(!names.includes('view_image'), 'view_image stays tied to seeing');
});
