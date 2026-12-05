/**
 * image-raster.js — measuring a picture's shape as text (measure_image).
 *
 * A Familiar on a connection that can't see pictures only ever gets a prose
 * description of one, and prose can't tell it where an outline runs. This
 * turns a picture into numbers it can work with: the picture's size, the
 * shape's bounding box and centre, how much of the picture it covers, a grid
 * of square cells showing where the shape is, and (on request) the filled
 * stretches of each grid row.
 *
 * Code does every measurement; nothing here asks a model for a value. What
 * counts as "the shape" is decided here too: by transparency when the picture
 * has it, otherwise by how far each pixel's colour is from the colour along the
 * border (the background), with the cut-off picked by Otsu's method.
 *
 * Decoding uses sharp, loaded lazily (describe-input.js). Without it, measuring
 * returns a plain error instead of throwing. The pure parts (foregroundMask,
 * rasterize, formatRaster) take raw RGBA pixels and are tested without sharp.
 */

import { loadSharp } from './describe-input.js';

/** File types measure_image opens by path. */
export const MEASURABLE_IMAGE_RE = /\.(png|jpe?g|webp|gif|svg)$/i;
/** Largest file measure_image opens by path. */
export const MEASURE_MAX_BYTES = 20 * 1024 * 1024;

export const DEFAULT_COLUMNS = 64;
export const MIN_COLUMNS = 16;
export const MAX_COLUMNS = 120;
export const MAX_ROWS = 160;
/** Samples per cell edge on the working copy. 8×8 = 64 samples per cell. */
const SAMPLES_PER_CELL = 8;
/** The working copy never exceeds this many pixels (decode cost, memory). */
const MAX_WORK_PIXELS = 4_000_000;
/** Below this colour distance from the background, nothing counts as shape. */
const MIN_COLOUR_THRESHOLD = 16;

/** Coverage → character. Filled (for runs) means over half the cell. */
export const GRID_KEY = Object.freeze([
  { min: 0.875, ch: '#' },
  { min: 0.5, ch: '+' },
  { min: 0.125, ch: '.' },
  { min: 0, ch: ' ' },
]);
const FILLED_AT = 0.5;

export function clampColumns(n) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return DEFAULT_COLUMNS;
  return Math.max(MIN_COLUMNS, Math.min(MAX_COLUMNS, v));
}

function charFor(coverage) {
  for (const k of GRID_KEY) if (coverage >= k.min) return k.ch;
  return ' ';
}

function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** Otsu's threshold over a 256-bin histogram. Returns the bin that splits best. */
export function otsuThreshold(hist) {
  let total = 0, sumAll = 0;
  for (let i = 0; i < 256; i++) { total += hist[i]; sumAll += i * hist[i]; }
  if (!total) return 0;
  let wB = 0, sumB = 0, best = 0, bestVar = -1;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVar) { bestVar = between; best = t; }
  }
  return best;
}

/** How close (per channel, 0–255) a pixel must be to a picked colour to count. */
export const MATCH_TOLERANCE = 48;

const hex = (rgb) => '#' + rgb.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');

/**
 * What to measure: 'auto' (the whole shape against see-through or the border
 * colour), 'dark' / 'light' (the darker or lighter parts of the shape), or a
 * colour like '#e81ce8' (just the parts in that colour).
 * @returns {{kind:'auto'|'dark'|'light'}|{kind:'colour', rgb:number[]}|{error:string}}
 */
export function parseShape(v) {
  if (v == null || (typeof v === 'string' && !v.trim())) return { kind: 'auto' };
  const s = String(v).trim().toLowerCase();
  if (s === 'auto' || s === 'dark' || s === 'light') return { kind: s };
  const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/.exec(s);
  if (!m) return { error: 'shape can be "auto", "dark", "light", or a colour like "#e81ce8"' };
  const h = m[1].length === 3 ? m[1].split('').map(c => c + c).join('') : m[1];
  return { kind: 'colour', rgb: [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)) };
}

const opaqueAt = (data, channels, i) => channels !== 4 || data[i * 4 + 3] >= 128;

/**
 * The main colours of the visible pixels, biggest first (buckets of 16 per
 * channel, each reported as its average colour).
 * @returns {Array<{hex:string, share:number}>}
 */
export function paletteOf({ width, height, channels, data }, { max = 6, minShare = 0.01 } = {}) {
  const buckets = new Map();
  let seen = 0;
  for (let i = 0; i < width * height; i++) {
    if (!opaqueAt(data, channels, i)) continue;
    const o = i * channels;
    const key = ((data[o] >> 4) << 8) | ((data[o + 1] >> 4) << 4) | (data[o + 2] >> 4);
    let b = buckets.get(key);
    if (!b) { b = { n: 0, r: 0, g: 0, b: 0 }; buckets.set(key, b); }
    b.n++; b.r += data[o]; b.g += data[o + 1]; b.b += data[o + 2];
    seen++;
  }
  if (!seen) return [];
  return [...buckets.values()]
    .sort((a, b) => b.n - a.n)
    .filter(b => b.n / seen >= minShare)
    .slice(0, max)
    .map(b => ({ hex: hex([b.r / b.n, b.g / b.n, b.b / b.n]), share: b.n / seen }));
}

/**
 * Which pixels belong to the shape.
 * @param {{width:number,height:number,channels:number,data:Uint8Array|Buffer}} px  raw pixels (3 or 4 channels)
 * @param {{shape?: object}} [opts]  a parseShape result (default auto)
 * @returns {{ mask: Uint8Array, basis: 'transparency'|'colour'|'dark'|'light'|'match', threshold: number,
 *             background: number[]|null, match?: string }}
 */
export function foregroundMask(px, { shape = { kind: 'auto' } } = {}) {
  const { width, height, channels, data } = px;
  const n = width * height;
  const mask = new Uint8Array(n);
  if (shape.kind === 'colour') {
    const [r0, g0, b0] = shape.rgb;
    for (let i = 0; i < n; i++) {
      if (!opaqueAt(data, channels, i)) continue;
      const o = i * channels;
      const d = Math.max(Math.abs(data[o] - r0), Math.abs(data[o + 1] - g0), Math.abs(data[o + 2] - b0));
      mask[i] = d <= MATCH_TOLERANCE ? 1 : 0;
    }
    return { mask, basis: 'match', threshold: MATCH_TOLERANCE, background: null, match: hex(shape.rgb) };
  }
  if (shape.kind === 'dark' || shape.kind === 'light') {
    const lum = new Uint8Array(n);
    const hist = new Array(256).fill(0);
    let lo = 255, hi = 0;
    for (let i = 0; i < n; i++) {
      if (!opaqueAt(data, channels, i)) continue;
      const o = i * channels;
      const y = Math.round(0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2]);
      lum[i] = y; hist[y]++;
      if (y < lo) lo = y; if (y > hi) hi = y;
    }
    // One brightness all over: there's no darker or lighter part to pick.
    if (hi - lo < MIN_COLOUR_THRESHOLD) return { mask, basis: shape.kind, threshold: null, background: null, flat: true };
    const t = otsuThreshold(hist) + 1;   // dark: below t, light: t and up
    for (let i = 0; i < n; i++) {
      if (!opaqueAt(data, channels, i)) continue;
      mask[i] = (shape.kind === 'dark' ? lum[i] < t : lum[i] >= t) ? 1 : 0;
    }
    return { mask, basis: shape.kind, threshold: t, background: null };
  }
  if (channels === 4) {
    let clear = 0, solid = 0;
    for (let i = 0; i < n; i++) { if (data[i * 4 + 3] >= 128) solid++; else clear++; }
    if (clear > 0 && solid > 0) {
      for (let i = 0; i < n; i++) mask[i] = data[i * 4 + 3] >= 128 ? 1 : 0;
      return { mask, basis: 'transparency', threshold: 128, background: null };
    }
  }
  // No usable transparency: the background is the median colour along the border.
  const border = [[], [], []];
  const take = (x, y) => { const o = (y * width + x) * channels; for (let c = 0; c < 3; c++) border[c].push(data[o + c]); };
  for (let x = 0; x < width; x++) { take(x, 0); if (height > 1) take(x, height - 1); }
  for (let y = 1; y < height - 1; y++) { take(0, y); if (width > 1) take(width - 1, y); }
  const bg = border.map(median);
  const dist = new Uint8Array(n);
  const hist = new Array(256).fill(0);
  for (let i = 0; i < n; i++) {
    const o = i * channels;
    const d = Math.max(Math.abs(data[o] - bg[0]), Math.abs(data[o + 1] - bg[1]), Math.abs(data[o + 2] - bg[2]));
    dist[i] = d;
    hist[d]++;
  }
  const threshold = Math.max(MIN_COLOUR_THRESHOLD, otsuThreshold(hist) + 1);
  for (let i = 0; i < n; i++) mask[i] = dist[i] >= threshold ? 1 : 0;
  return { mask, basis: 'colour', threshold, background: bg };
}

/**
 * Lay a grid of square cells over the shape.
 * @param {object} px       raw pixels, as foregroundMask takes them
 * @param {object} [opts]
 * @param {number} [opts.columns=64]
 * @returns {{ width, height, columns, rows, cellPx, grid: string[], runs: Array<Array<[number,number]>>,
 *             bbox: {x0,y0,x1,y1}|null, centroid: {x,y}|null, share: number, basis, background }}
 *   All coordinates are in the pixels given (the caller scales them back).
 */
export function rasterize(px, { columns = DEFAULT_COLUMNS, shape = { kind: 'auto' } } = {}) {
  const { width, height } = px;
  const { mask, basis, background, match, threshold, flat } = foregroundMask(px, { shape });
  const palette = paletteOf(px);
  let cols = clampColumns(columns);
  let cellPx = width / cols;
  let rows = Math.max(1, Math.ceil(height / cellPx));
  if (rows > MAX_ROWS) {           // a very tall picture: widen the cells instead
    rows = MAX_ROWS;
    cellPx = height / MAX_ROWS;
    cols = Math.max(1, Math.ceil(width / cellPx));
  }
  const filled = new Float64Array(cols * rows);
  const total = new Float64Array(cols * rows);
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1, sx = 0, sy = 0, count = 0;
  for (let y = 0; y < height; y++) {
    const r = Math.min(rows - 1, Math.floor(y / cellPx));
    for (let x = 0; x < width; x++) {
      const c = Math.min(cols - 1, Math.floor(x / cellPx));
      const k = r * cols + c;
      total[k]++;
      if (mask[y * width + x]) {
        filled[k]++;
        count++; sx += x; sy += y;
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  }
  const grid = [];
  const runs = [];
  for (let r = 0; r < rows; r++) {
    let line = '';
    const rowRuns = [];
    let start = -1;
    for (let c = 0; c < cols; c++) {
      const k = r * cols + c;
      const cov = total[k] ? filled[k] / total[k] : 0;
      line += charFor(cov);
      const on = cov >= FILLED_AT;
      if (on && start < 0) start = c;
      if (!on && start >= 0) { rowRuns.push([start, c - 1]); start = -1; }
    }
    if (start >= 0) rowRuns.push([start, cols - 1]);
    grid.push(line);
    runs.push(rowRuns);
  }
  return {
    width, height, columns: cols, rows, cellPx, grid, runs, basis, background, match, threshold, palette, flat: flat === true,
    bbox: count ? { x0, y0, x1, y1 } : null,
    centroid: count ? { x: sx / count, y: sy / count } : null,
    share: count / (width * height),
  };
}

function ruler(cols) {
  let tens = '', ones = '';
  for (let c = 0; c < cols; c++) {
    tens += c % 10 === 0 ? String(Math.floor(c / 10) % 10) : ' ';
    ones += String(c % 10);
  }
  return [tens, ones];
}

/**
 * Text the Familiar reads. `frame` maps the measured pixels back onto the
 * whole picture: scale (whole-picture px per measured px) and the crop origin.
 */
export function formatRaster(r, { runs = false, frame = {} } = {}) {
  const scale = frame.scale ?? 1;
  const ox = frame.offsetX ?? 0, oy = frame.offsetY ?? 0;
  const fullW = frame.fullWidth ?? r.width, fullH = frame.fullHeight ?? r.height;
  const cropped = frame.cropped === true;
  const px = (v, o) => Math.round(v * scale + o);
  const cell = r.cellPx * scale;
  const cellTxt = Number.isInteger(Math.round(cell * 100) / 100) ? String(Math.round(cell)) : cell.toFixed(1);
  const out = [];

  out.push(`Picture: ${fullW}×${fullH} px.` + (cropped
    ? ` I measured just the part from x ${ox}, y ${oy} (${Math.round(r.width * scale)}×${Math.round(r.height * scale)} px); every number below is in the whole picture's pixels.`
    : ''));
  if (r.palette?.length) {
    out.push(`Main colours: ${r.palette.map(p => `${p.hex} ${Math.max(1, Math.round(p.share * 100))}%`).join(', ')}. (To measure just one, I pass it as shape.)`);
  }
  const basisLine = {
    transparency: 'The shape = everything that isn\'t see-through.',
    colour: `The shape = everything that isn't the background colour (${r.background ? hex(r.background) : '?'}, taken from the border).`,
    dark: 'The shape = the darker parts.',
    light: 'The shape = the lighter parts.',
    match: `The shape = the parts close to ${r.match}.`,
  }[r.basis];
  out.push(basisLine);

  if (!r.bbox) {
    out.push(r.basis === 'match'
      ? `Nothing in it is close to ${r.match}.`
      : r.flat
        ? 'It\'s all about the same brightness, so there\'s no darker or lighter part.'
        : 'I found no shape in it: it\'s all one colour or all see-through.');
    return out.join('\n');
  }
  const b = r.bbox;
  const bx0 = px(b.x0, ox), by0 = px(b.y0, oy);
  const bx1 = px(b.x1 + 1, ox) - 1, by1 = px(b.y1 + 1, oy) - 1;
  out.push(`Edges of the shape: x ${bx0}–${bx1}, y ${by0}–${by1} (${bx1 - bx0 + 1}×${by1 - by0 + 1} px). Middle of the shape: x ${px(r.centroid.x + 0.5, ox)}, y ${px(r.centroid.y + 0.5, oy)}. It covers ${Math.round(r.share * 100)}% of ${cropped ? 'that part' : 'the picture'}.`);
  if (scale > 1.01) out.push(`I worked on a smaller copy, so pixel numbers can be off by about ${Math.ceil(scale)} px.`);
  out.push(`Grid: ${r.columns} columns × ${r.rows} rows. Each cell is a ${cellTxt}×${cellTxt} px square, so distances on the grid are true. Column c starts at x ${ox} + c×${cellTxt}, row n at y ${oy} + n×${cellTxt}.`);
  out.push('Key: "#" full, "+" over half, "." a little, " " empty. The | marks are the grid\'s edges.');

  const [tens, ones] = ruler(r.columns);
  const pad = String(r.rows - 1).length;
  const lead = ' '.repeat(pad + 1);
  out.push(`${lead} ${tens}`);
  out.push(`${lead} ${ones}`);
  r.grid.forEach((line, i) => out.push(`${String(i).padStart(pad)} |${line}|`));

  if (runs) {
    out.push('Filled stretches per row (cells over half full, first–last column; rows not listed are empty):');
    r.runs.forEach((rr, i) => {
      if (rr.length) out.push(`row ${i}: ${rr.map(([a, z]) => (a === z ? `${a}` : `${a}–${z}`)).join(', ')}`);
    });
  }
  return out.join('\n');
}

function cropBox(crop, w, h) {
  if (!crop || typeof crop !== 'object') return null;
  const n = (v) => Math.round(Number(v));
  let x = n(crop.x), y = n(crop.y), cw = n(crop.width), ch = n(crop.height);
  if (![x, y, cw, ch].every(Number.isFinite)) return { error: 'the crop needs x, y, width and height as numbers' };
  x = Math.max(0, Math.min(w - 1, x));
  y = Math.max(0, Math.min(h - 1, y));
  cw = Math.max(1, Math.min(w - x, cw));
  ch = Math.max(1, Math.min(h - y, ch));
  return { left: x, top: y, width: cw, height: ch };
}

/**
 * Decode a picture and measure it.
 * @returns {Promise<{ok:true, text:string, result:object}|{ok:false, error:string}>}  never throws
 */
export async function measureImage(buffer, { columns = DEFAULT_COLUMNS, runs = false, crop = null, shape = null, loadConverter = loadSharp } = {}) {
  if (!buffer || !buffer.length) return { ok: false, error: 'the file is empty' };
  const pick = parseShape(shape);
  if (pick.error) return { ok: false, error: pick.error };
  const sharp = await loadConverter();
  if (!sharp) return { ok: false, error: 'the image library (sharp) isn\'t installed here, so I can\'t open pictures' };
  try {
    const opts = { animated: false, failOn: 'none' };
    let meta = await sharp(buffer, opts).metadata();
    if (meta.format === 'svg') opts.density = 288;        // draw vectors big enough to measure
    let src = buffer;
    if (meta.orientation && meta.orientation > 1) {       // a phone photo stored sideways
      src = await sharp(buffer, opts).rotate().toBuffer();
      meta = await sharp(src, opts).metadata();
    } else if (opts.density) {
      meta = await sharp(buffer, opts).metadata();
    }
    const fullWidth = meta.width, fullHeight = meta.height;
    if (!fullWidth || !fullHeight) return { ok: false, error: 'I couldn\'t read its size' };

    const box = cropBox(crop, fullWidth, fullHeight);
    if (box?.error) return { ok: false, error: box.error };
    const areaW = box ? box.width : fullWidth;
    const areaH = box ? box.height : fullHeight;

    // Working copy: about SAMPLES_PER_CELL samples per cell edge, never upscaled.
    const cols = clampColumns(columns);
    let workW = Math.min(areaW, cols * SAMPLES_PER_CELL);
    let workH = Math.max(1, Math.round(areaH * (workW / areaW)));
    const maxH = Math.min(areaH, MAX_ROWS * SAMPLES_PER_CELL);
    if (workH > maxH) {
      workH = maxH;
      workW = Math.max(1, Math.round(areaW * (workH / areaH)));
    }
    if (workW * workH > MAX_WORK_PIXELS) {
      const k = Math.sqrt(MAX_WORK_PIXELS / (workW * workH));
      workW = Math.max(1, Math.floor(workW * k));
      workH = Math.max(1, Math.floor(workH * k));
    }

    let img = sharp(src, opts);
    if (box) img = img.extract(box);
    // A plain averaging filter: sharper ones overshoot and invent colours at edges.
    if (workW !== areaW || workH !== areaH) img = img.resize(workW, workH, { fit: 'fill', kernel: 'linear' });
    const { data, info } = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });

    const result = rasterize({ width: info.width, height: info.height, channels: info.channels, data }, { columns: cols, shape: pick });
    const text = formatRaster(result, {
      runs,
      frame: {
        scale: areaW / info.width,
        offsetX: box ? box.left : 0,
        offsetY: box ? box.top : 0,
        fullWidth, fullHeight,
        cropped: !!box,
      },
    });
    return { ok: true, text, result };
  } catch (err) {
    return { ok: false, error: `it didn't decode as a picture (${err?.message ?? err})` };
  }
}
