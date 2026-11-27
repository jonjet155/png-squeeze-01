// png-squeeze-01 entry v2: lossless PNG compressor.
// Forms (palette / grey / grey+alpha / RGB / RGBA / tRNS-key), per-row filter
// screening (fixed-0, pairs-bigram screen, brute-force-by-zlib-L4) and a
// custom optimal-parse DEFLATE (hash-chain finder, forward DP over all
// lengths, adaptive block splitting, exact block costs) in deflate.mjs.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { deflateOptimal } from './deflate.mjs';

const W = 1280, H = 720;
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC32 / PNG writing ----------
const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(b, s = 0, e = b.length) { let c = -1; for (let i = s; i < e; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size), v = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [ty, d] of chunks) {
    v.setUint32(at, d.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = ty.charCodeAt(i);
    out.set(d, at + 8);
    v.setUint32(at + 8 + d.length, crc32(out, at + 4, at + 8 + d.length));
    at += 12 + d.length;
  }
  return out;
}
function ihdr(ct) {
  const d = new Uint8Array(13), v = new DataView(d.buffer);
  v.setUint32(0, W); v.setUint32(4, H); d[8] = 8; d[9] = ct;
  return d;
}

// ---------- PNG decode (input is a stored type-6 PNG; unfilter generally) ----------
function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, w = 0, h = 0, ct = 6, pal = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const ty = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (ty === 'IHDR') { const dv = new DataView(data.buffer, data.byteOffset, 13); w = dv.getUint32(0); h = dv.getUint32(4); ct = data[9]; }
    else if (ty === 'PLTE') pal = data;
    else if (ty === 'tRNS') trns = data;
    else if (ty === 'IDAT') idat.push(data);
    else if (ty === 'IEND') break;
  }
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  const stride = w * ch;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)], src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? samples[o + i - ch] : 0, b = y > 0 ? samples[p + i] : 0, c = y > 0 && i >= ch ? samples[p + i - ch] : 0;
      const r = raw[src + i];
      samples[o + i] = ft === 0 ? r : ft === 1 ? r + a : ft === 2 ? r + b : ft === 3 ? r + ((a + b) >> 1) : r + paeth(a, b, c);
    }
  }
  const n = w * h, rgba = new Uint8Array(n * 4);
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) { const g = samples[i]; rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255; }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; }
  } else {
    const lut = new Uint8Array((pal.length / 3) * 4);
    for (let e = 0; e < pal.length / 3; e++) {
      lut[e * 4] = pal[e * 3]; lut[e * 4 + 1] = pal[e * 3 + 1]; lut[e * 4 + 2] = pal[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) { const e = samples[i] * 4; rgba[d] = lut[e]; rgba[d + 1] = lut[e + 1]; rgba[d + 2] = lut[e + 2]; rgba[d + 3] = lut[e + 3]; }
  }
  return rgba;
}

// ---------- analysis / forms ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i], k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const first = new Map();
  if (order === 'first') {
    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length >>> 2);
    for (let i = 0; i < u32.length; i++) if (!first.has(u32[i])) first.set(u32[i], i);
  }
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return first.get(x.word) - first.get(y.word);
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2, u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) forms.push(paletteForm(rgba, colours, order));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 255, 0, key & 255);
  }
  forms.push({ colourType: ct, bpp: { 0: 1, 2: 3, 4: 2, 6: 4 }[ct], samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------- filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); return; }
  if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]); return; }
  if (type === 3) { for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0, b = prev === null ? 0 : prev[i], c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function signedSum(row) { let s = 0; for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; } return s; }
function filtered(samples, bpp, choice) {
  const stride = W * bpp, raw = new Uint8Array(H * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') {
        cost = 0;
        stamp++;
        for (let i = 1; i < trial[t].length; i++) {
          const pair = (trial[t][i - 1] << 8) | trial[t][i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; cost++; }
        }
      } else cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}
const z9 = (d) => deflateSync(d, { level: 9, memLevel: 9 }).length;

// ---------- per-band filter selection ----------
// Filter rows [y0, y1) with one scheme; `prevFiltered` is the filtered bytes
// written before this band (for the brute cost's dictionary context).
function filterBand(samples, bpp, y0, y1, scheme, prevFiltered) {
  const stride = W * bpp;
  const raw = new Uint8Array((y1 - y0) * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = y0; y < y1; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = (y - y0) * (stride + 1);
    if (typeof scheme === 'number') {
      raw[at] = scheme;
      filterRow(scheme, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = Buffer.concat([prevFiltered, raw.subarray(0, at)]).subarray(-32768);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (scheme === 'minsum') cost = signedSum(trial[t]);
      else if (scheme === 'pairs') {
        cost = 0;
        stamp++;
        for (let i = 1; i < trial[t].length; i++) {
          const pair = (trial[t][i - 1] << 8) | trial[t][i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; cost++; }
        }
      } else cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}
// Per-band (16-row) filter selection: each band tries every scheme and keeps
// the one whose zlib-L6 stream (after the previous bands) is smallest.
// Regions of a screenshot differ (flat UI vs photo), so per-band beats one
// global scheme (practice: i002 -2,793, i003 -1,582, i006 -854, i007 -604
// bytes under zlib L9; i008 prefers global-0, guarded by the caller).
const BAND_SCHEMES = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];
function filteredPerBand(samples, bpp) {
  const stride = W * bpp;
  const out = new Uint8Array(H * (stride + 1));
  let prevFiltered = new Uint8Array(0);
  for (let y0 = 0; y0 < H; y0 += 16) {
    const y1 = Math.min(H, y0 + 16);
    let bestRaw = null, bestCost = Infinity;
    for (const s of BAND_SCHEMES) {
      const raw = filterBand(samples, bpp, y0, y1, s, prevFiltered);
      const cost = deflateSync(raw, prevFiltered.length === 0 ? { level: 6, memLevel: 9 } : { level: 6, memLevel: 9, dictionary: prevFiltered.subarray(-32768) }).length;
      if (cost < bestCost) { bestCost = cost; bestRaw = raw; }
    }
    out.set(bestRaw, y0 * (stride + 1));
    prevFiltered = Buffer.concat([prevFiltered, bestRaw]).subarray(-32768);
  }
  return out;
}

// ---------- encode one image ----------
// Per form, pick the filtered data to deflate. Palette forms try fixed-0 and
// minsum (cheap). Channel forms use per-band (16-row) filter selection, kept
// only when it beats global fixed-0 under zlib L9 (it loses on i008).
// Forms are screened by zlib level 9 (cheap) and the custom optimal-parse
// deflate runs ONCE, on the best form's data.
function encode(rgba) {
  const forms = formsOf(rgba);
  let best = null;
  for (const form of forms) {
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    let data;
    if (form.colourType === 3) {
      const d0 = filtered(form.samples, form.bpp, 0);
      const dm = filtered(form.samples, form.bpp, 'minsum');
      data = z9(dm) < z9(d0) ? dm : d0;
    } else {
      const d0 = filtered(form.samples, form.bpp, 0);
      const pb = filteredPerBand(form.samples, form.bpp);
      data = z9(pb) < z9(d0) ? pb : d0;
    }
    const bytes = z9(data) + chunks;
    if (best === null || bytes < best.bytes) best = { bytes, form, data };
  }
  // Cheap deflate config (chainCap 1024, window 8): the richer configs
  // (deeper chain, wider window) gain ~3,700 points on the small images but
  // cost +8 s, pushing the set to ~47 s here — too close to the 60 s wall
  // for the grader's single CPU. Safety first.
  const z = deflateOptimal(best.data, { chainCap: 1024, window: 8, iterations: 2 });
  const chunks = [['IHDR', ihdr(best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(z)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

for (const id of readdirSync(I).sort()) {
  const rgba = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(rgba));
}
