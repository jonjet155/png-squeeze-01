// Optimal-ish DEFLATE encoder (zlib stream) for png-squeeze-01.
// Written from the DEFLATE format (RFC 1951) and the PNG filter pipeline:
// hash-chain LZ77 with lazy matching, per-block dynamic Huffman tables
// (length-limited via a heap build + zlib-style overflow fix), block-size
// selection by estimated cost, canonical codes, bit-exact writer.
// No Node zlib is used for the stream itself; only node builtins.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenSym(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distSym(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}

// ---------- Huffman lengths: heap tree build, then zlib-style overflow fix ----------
function huffLengths(freq, maxLen) {
  const n = freq.length;
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  const lengths = new Uint8Array(n);
  if (used.length === 0) { lengths[0] = 1; lengths[1] = 1; return lengths; }
  if (used.length === 1) {
    // One symbol alone cannot form a complete code: pair it with a dummy.
    lengths[used[0]] = 1;
    lengths[used[0] === 0 ? 1 : 0] = 1;
    return lengths;
  }
  // Two-queue Huffman over (freq, leaves[]) nodes.
  const q1 = used.slice().sort((a, b) => freq[a] - freq[b] || a - b).map((s) => ({ f: freq[s], leaves: [s] }));
  const q2 = [];
  let i1 = 0, i2 = 0;
  const take = () => {
    if (i2 >= q2.length) return q1[i1++];
    if (i1 >= q1.length) return q2[i2++];
    return q2[i2].f <= q1[i1].f ? q2[i2++] : q1[i1++];
  };
  const depth = new Uint8Array(n);
  while (q1.length - i1 + (q2.length - i2) > 1) {
    const a = take(), b = take();
    for (const s of a.leaves) depth[s]++;
    for (const s of b.leaves) depth[s]++;
    const node = { f: a.f + b.f, leaves: a.leaves.concat(b.leaves) };
    q2.push(node);
  }
  // bl_count + overflow fix (as in zlib's gen_bitlen).
  const bl = new Int32Array(maxLen + 1);
  for (const s of used) bl[Math.min(depth[s], maxLen)]++;
  let overflow = 0;
  for (const s of used) if (depth[s] > maxLen) overflow++;
  while (overflow > 0) {
    let bits = maxLen - 1;
    while (bl[bits] === 0) bits--;
    bl[bits]--;
    bl[bits + 1] += 2;
    bl[maxLen]--;
    overflow -= 2;
  }
  // Reassign lengths by frequency (shortest to most frequent).
  const byFreq = used.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  let k = 0;
  for (let len = 1; len <= maxLen; len++) {
    for (let j = 0; j < bl[len]; j++) lengths[byFreq[k++]] = len;
  }
  // Repair the Kraft sum to exactly 1 (a complete prefix code): the overflow
  // fix above can leave it short (zlib rejects incomplete litlen/dist codes
  // and any incomplete code-length code). All arithmetic in units of 2^-maxLen.
  {
    const FULL = 1 << maxLen;
    let kraft = 0;
    for (const s of used) kraft += 1 << (maxLen - lengths[s]);
    // A lone symbol (or none) cannot form a complete code: add a dummy.
    if (used.length <= 1) {
      const dummy = used.length === 0 ? 0 : (used[0] === 0 ? 1 : 0);
      if (used.length === 0) { lengths[0] = 1; lengths[1] = 1; }
      else { lengths[used[0]] = 1; lengths[dummy] = 1; }
      kraft = FULL;
    }
    while (kraft > FULL) {
      let best = -1;
      for (const s of used) {
        if (lengths[s] >= maxLen) continue;
        if (best < 0 || freq[s] < freq[best] || (freq[s] === freq[best] && lengths[s] < lengths[best])) best = s;
      }
      if (best < 0) break;
      kraft -= 1 << (maxLen - lengths[best] - 1);
      lengths[best]++;
    }
    while (kraft < FULL) {
      let best = -1;
      for (const s of used) {
        if (lengths[s] <= 1) continue;
        const add = 1 << (maxLen - lengths[s]);
        if (kraft + add > FULL) continue;
        if (best < 0 || freq[s] > freq[best]) best = s;
      }
      if (best < 0) break;
      kraft += 1 << (maxLen - lengths[best]);
      lengths[best]--;
    }
  }
  return lengths;
}

function canonCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const bl = new Int32Array(16);
  for (let i = 0; i < n; i++) bl[lengths[i]]++;
  bl[0] = 0;
  let code = 0;
  const next = new Int32Array(16);
  for (let b = 1; b < 16; b++) { code = (code + bl[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l !== 0) {
      // Store bit-reversed code so the writer can push LSB-first.
      let c = next[l]++, r = 0;
      for (let j = 0; j < l; j++) { r = (r << 1) | (c & 1); c >>>= 1; }
      codes[i] = r;
    }
  }
  return codes;
}

// ---------- bit writer ----------
class Bits {
  constructor(cap) { this.buf = new Uint8Array(Math.max(1024, cap)); this.at = 0; this.acc = 0; this.nbits = 0; this.written = 0; }
  put(val, len) {
    this.written += len;
    this.acc |= val << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      if (this.at >= this.buf.length) { const nb = new Uint8Array(this.buf.length * 2); nb.set(this.buf); this.buf = nb; }
      this.buf[this.at++] = this.acc & 255;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  finish() {
    if (this.nbits > 0) {
      if (this.at >= this.buf.length) { const nb = new Uint8Array(this.buf.length * 2); nb.set(this.buf); this.buf = nb; }
      this.buf[this.at++] = this.acc & 255;
      this.acc = 0; this.nbits = 0;
    }
    return this.buf.subarray(0, this.at);
  }
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- LZ77: prev-chain over the whole input, lazy parse ----------
// Symbol stream: three parallel arrays kind (0 literal, 1 match), lit
// (literal byte or match length), dist (0 for literals).
// buildFinder returns find(i) -> [len, dist, len2, dist2]: the longest match
// at i and the longest match at distance <= 1024 (cheap distances often win
// over a slightly longer far match).
function buildFinder(data, chainCap) {
  const n = data.length;
  const HSIZE = 1 << 17;
  const head = new Int32Array(HSIZE).fill(-1);
  const prev = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & (HSIZE - 1));
      prev[i] = head[h];
      head[h] = i;
    } else prev[i] = -1;
  }
  // Word view for fast long-match comparison (only when the data is aligned).
  const aligned = data.byteOffset % 4 === 0 && data.length % 4 === 0;
  const u32 = aligned ? new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2) : null;
  const find = (i, maxLen = 258) => {
    let bestLen = 0, bestDist = 0, bestLen2 = 0, bestDist2 = 0;
    let p = i + 2 < n ? prev[i] : -1;
    let steps = 0;
    const limit = i > 32768 ? i - 32768 : 0;
    const max = Math.min(maxLen, n - i);
    while (p >= limit && p >= 0 && steps < chainCap) {
      steps++;
      if (bestLen > 0 && (p + bestLen >= n || data[p + bestLen] !== data[i + bestLen])) { p = prev[p]; continue; }
      let len = 0;
      if (u32 !== null && (p & 3) === (i & 3)) {
        // Compare bytes until word-aligned, then whole words, then the tail.
        while (len < max && ((p + len) & 3) !== 0 && data[p + len] === data[i + len]) len++;
        while (len + 4 <= max && u32[(p + len) >> 2] === u32[(i + len) >> 2]) len += 4;
      }
      while (len < max && data[p + len] === data[i + len]) len++;
      if (len > bestLen) {
        bestLen = len; bestDist = i - p;
        if (len >= 258) break;
        // Only a really long match justifies stopping early: the deep
        // entries of a chain often hold much longer matches (a 64-byte
        // match at step 128 must not hide a 258-byte one further down).
        if (len >= 128 && steps >= 256) break;
      }
      const d = i - p;
      if (d <= 1024 && len > bestLen2) { bestLen2 = len; bestDist2 = d; }
      // Long chains for a short best match are rarely worth walking fully.
      if (steps >= 256 && bestLen < 8) break;
      if (steps >= 1024 && bestLen < 16) break;
      p = prev[p];
    }
    return [bestLen, bestDist, bestLen2, bestDist2];
  };
  return { find, prev };
}

function lazyParse(data, finder) {
  const n = data.length;
  const find = finder.find;
  const kind = [], lit = [], dist = [];
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  let i = 0;
  while (i < n) {
    let [len, d] = i + 2 < n ? find(i) : [0, 0, 0, 0];
    if (len >= 3) {
      // Lazy: is the match at i+1 better? (Skip when the match is already long.)
      if (len < 128 && i + 1 < n - 2) {
        const [len2] = find(i + 1);
        if (len2 > len) {
          kind.push(0); lit.push(data[i]); dist.push(0); litFreq[data[i]]++;
          i++;
          continue;
        }
      }
      kind.push(1); lit.push(len); dist.push(d);
      litFreq[257 + lenSym(len)]++;
      distFreq[distSym(d)]++;
      i += len;
    } else {
      kind.push(0); lit.push(data[i]); dist.push(0); litFreq[data[i]]++;
      i++;
    }
  }
  return { kind, lit, dist, litFreq, distFreq };
}

// Length/dist symbol tables (static).
const LEN_SYM = new Uint8Array(259);
for (let l = 3; l <= 258; l++) LEN_SYM[l] = lenSym(l);
const DIST_SYM = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) DIST_SYM[d] = distSym(d);

// Lengths at which the length-symbol changes (plus 258): the only lengths a
// DP transition needs to try, since within one length-symbol class a longer
// match costs the same code length plus one extra bit per byte.
const BOUND_LENS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

// Forward DP optimal parse. litLen/distLen are current Huffman lengths
// (Float64 cost per symbol). `windows` (Uint8Array, optional) restricts match
// starts to marked positions (e.g. near a lazy parse's symbol boundaries);
// other positions take literals only. Transitions per match start: literal,
// all length-boundary lengths at the longest match's distance and at the best
// short-distance match's distance. `range` (optional [start, end)) restricts
// the parse to one byte range (for per-block re-parsing); the match cache is
// global (keyed by absolute position) so finder work is shared. Returns the
// symbol stream {kind, lit, dist, litFreq, distFreq} plus the match cache so
// a second DP pass reuses the finder work.
function optimalParse(data, finder, litLen, distLen, cache, windows = null, range = null) {
  const n = data.length;
  const find = finder.find;
  const start = range ? range[0] : 0;
  const end = range ? range[1] : n;
  // Per-length full cost: litlen code length + extra bits.
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litLen[257 + LEN_SYM[l]] + LEN_EXTRA[LEN_SYM[l]];
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLen[b];
  const distCostOf = (d) => distLen[DIST_SYM[d]] + DIST_EXTRA[DIST_SYM[d]];
  const cost = new Float64Array(n + 1);
  for (let i = 0; i <= n; i++) cost[i] = Infinity;
  cost[start] = 0;
  // Parent pointers at the TARGET: the transition that achieved cost[j].
  const par = new Int32Array(n + 1);
  const parLen = new Uint16Array(n + 1);
  const parDist = new Int32Array(n + 1);
  const relax = (j, i, len, d, c) => {
    if (c < cost[j]) { cost[j] = c; par[j] = i; parLen[j] = len; parDist[j] = d; }
  };
  // Match cache: first DP pass fills it from the finder; later passes reuse it.
  let clen = null, cdist = null, clen2 = null, cdist2 = null, filling = false;
  if (cache) {
    if (!cache.filled) {
      filling = true;
      cache.clen = clen = new Uint16Array(n);
      cache.cdist = cdist = new Int32Array(n);
      cache.clen2 = clen2 = new Uint16Array(n);
      cache.cdist2 = cdist2 = new Int32Array(n);
    } else {
      clen = cache.clen; cdist = cache.cdist; clen2 = cache.clen2; cdist2 = cache.cdist2;
    }
  }
  for (let i = start; i < end; i++) {
    const ci = cost[i];
    relax(i + 1, i, 0, 0, ci + litCost[data[i]]);
    if (i + 2 >= end) continue;
    if (windows !== null && windows[i] === 0) continue;
    let len, d, len2, d2;
    if (filling) {
      [len, d, len2, d2] = find(i);
      clen[i] = len; cdist[i] = d; clen2[i] = len2; cdist2[i] = d2;
    } else if (cache) { len = clen[i]; d = cdist[i]; len2 = clen2[i]; d2 = cdist2[i]; }
    else [len, d, len2, d2] = find(i);
    // Cap matches at the range end.
    const maxLen = end - i;
    if (len > maxLen) len = maxLen;
    if (len2 > maxLen) len2 = maxLen;
    if (len >= 3) {
      const dc = distCostOf(d);
      // All lengths at this distance (not just length-symbol boundaries):
      // the optimal length often lands mid-class, where the next match
      // starts. The DP loop is cheap vs the finder, so this is affordable.
      for (let L = 3; L <= len; L++) {
        const c = ci + lenCost[L] + dc;
        if (c < cost[i + L]) { cost[i + L] = c; par[i + L] = i; parLen[i + L] = L; parDist[i + L] = d; }
      }
    }
    if (len2 >= 3 && d2 !== d) {
      const dc = distCostOf(d2);
      for (let L = 3; L <= len2; L++) {
        const c = ci + lenCost[L] + dc;
        if (c < cost[i + L]) { cost[i + L] = c; par[i + L] = i; parLen[i + L] = L; parDist[i + L] = d2; }
      }
    }
  }
  // Reconstruct backwards from end.
  const rev = [];
  {
    let j = end;
    while (j > start) {
      const i = par[j];
      const l = parLen[j];
      if (l === 0) rev.push([0, data[i], 0]);
      else rev.push([1, l, parDist[j]]);
      j = i;
    }
    rev.reverse();
  }
  const kind = [], lit = [], dist = [];
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  for (const [k, a, b] of rev) {
    if (k === 0) { kind.push(0); lit.push(a); dist.push(0); litFreq[a]++; }
    else { kind.push(1); lit.push(a); dist.push(b); litFreq[257 + LEN_SYM[a]]++; distFreq[DIST_SYM[b]]++; }
  }
  // Only a full-range filling pass marks the cache complete; a ranged
  // filling pass leaves it open so a later full pass still fills the rest.
  if (filling && start === 0 && end === n) cache.filled = true;
  return { kind, lit, dist, litFreq, distFreq };
}

// Exact bit cost of encoding a block with frequencies (lf, df): the cheaper
// of dynamic Huffman (exact header via the code-length RLE) and fixed Huffman.
function exactBlockBits(lf, df) {
  const ll = huffLengths(lf, 15);
  const dl = huffLengths(df, 15);
  let fixedBits = 3 + 7;
  for (let i = 0; i < 286; i++) if (lf[i]) fixedBits += lf[i] * (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8);
  for (let i = 0; i < 30; i++) if (df[i]) fixedBits += df[i] * 5;
  let nLit = 286;
  while (nLit > 257 && ll[nLit - 1] === 0) nLit--;
  let nDist = 30;
  while (nDist > 1 && dl[nDist - 1] === 0) nDist--;
  const lens = new Uint8Array(nLit + nDist);
  for (let i = 0; i < nLit; i++) lens[i] = ll[i];
  for (let i = 0; i < nDist; i++) lens[nLit + i] = dl[i];
  const clFreq = new Int32Array(19);
  let clBits = 0;
  {
    let j = 0;
    const push = (s, extra) => { clFreq[s]++; clBits += extra; };
    while (j < lens.length) {
      const v = lens[j];
      let run = 1;
      while (j + run < lens.length && lens[j + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) { const take = Math.min(r, 138); push(18, 7); r -= take; }
        if (r >= 3) { push(17, 3); r = 0; }
        while (r > 0) { push(0, 0); r--; }
      } else {
        push(v, 0);
        let r = run - 1;
        while (r >= 3) { const take = Math.min(r, 6); push(16, 2); r -= take; }
        while (r > 0) { push(v, 0); r--; }
      }
      j += run;
    }
  }
  const clLen = huffLengths(clFreq, 7);
  let nCl = 19;
  while (nCl > 4 && clLen[CL_ORDER[nCl - 1]] === 0) nCl--;
  let dynBits = 3 + 5 + 5 + 4 + 3 * nCl + clBits;
  // cl symbol code lengths: sum over the RLE sequence (recompute counts).
  // (clBits above counted only extra bits; add the code bits via clFreq.)
  for (let s = 0; s < 19; s++) dynBits += clFreq[s] * clLen[s];
  for (let i = 0; i < 286; i++) if (lf[i]) dynBits += lf[i] * ll[i];
  for (let i = 0; i < 30; i++) if (df[i]) dynBits += df[i] * dl[i];
  // Extra bits are determined by the symbol alone, so they are exact from
  // the frequencies: length extra bits per length symbol, distance extra
  // bits per distance symbol. (Omitting these undercounted the true cost
  // by ~30-60k bits per image and made block selection pick wrong layouts.)
  let extraBits = 0;
  for (let ls = 0; ls < 29; ls++) extraBits += lf[257 + ls] * LEN_EXTRA[ls];
  for (let ds = 0; ds < 30; ds++) extraBits += df[ds] * DIST_EXTRA[ds];
  fixedBits += extraBits;
  dynBits += extraBits;
  return Math.min(fixedBits, dynBits);
}

// ---------- adaptive block splitting ----------
// Cost (bits, exact) of encoding symbols [a,b) as one block with its own
// Huffman tables.
function rangeCost(lf, df) {
  return exactBlockBits(lf, df);
}
function freqsOf(parsed, a, b) {
  const lf = new Int32Array(286), df = new Int32Array(30);
  for (let i = a; i < b; i++) {
    if (parsed.kind[i] === 0) lf[parsed.lit[i]]++;
    else { lf[257 + LEN_SYM[parsed.lit[i]]]++; df[DIST_SYM[parsed.dist[i]]]++; }
  }
  lf[256]++;
  return { lf, df };
}
// Hierarchical split: recursively try splitting a symbol range at eighths;
// keep a split when it saves more than the threshold, down to minBytes.
function splitBlocks(parsed, pos, minBytes = 8192) {
  const out = [];
  const rec = (a, b) => {
    const span = pos[b] - pos[a];
    if (span < 2 * minBytes) { out.push([a, b]); return; }
    const { lf, df } = freqsOf(parsed, a, b);
    const whole = rangeCost(lf, df);
    let bestM = -1, bestCost = whole;
    for (let f = 1; f < 8; f++) {
      const m = a + Math.floor(((b - a) * f) / 8);
      if (m <= a || m >= b) continue;
      if (pos[m] - pos[a] < minBytes || pos[b] - pos[m] < minBytes) continue;
      const l1 = freqsOf(parsed, a, m), l2 = freqsOf(parsed, m, b);
      const c = rangeCost(l1.lf, l1.df) + rangeCost(l2.lf, l2.df);
      if (c < bestCost) { bestCost = c; bestM = m; }
    }
    if (bestM < 0 || whole - bestCost < 8) { out.push([a, b]); return; }
    rec(a, bestM);
    rec(bestM, b);
  };
  rec(0, parsed.kind.length);
  return out.map(([a, b]) => {
    const { lf, df } = freqsOf(parsed, a, b);
    return { from: a, to: b, lf, df };
  });
}

// ---------- block encoding ----------
function blockCostEstimate(litFreq, distFreq) {
  // Sum of freq * length under optimal lengths + rough header cost (bytes*8 bits).
  const ll = huffLengths(litFreq, 15);
  const dl = huffLengths(distFreq, 15);
  let bits = 0;
  for (let i = 0; i < 286; i++) if (litFreq[i]) bits += litFreq[i] * ll[i];
  for (let i = 0; i < 30; i++) if (distFreq[i]) bits += distFreq[i] * dl[i];
  // Dynamic header estimate: ~ (distinct lit + dist codes) * ~4 bits + fixed overhead.
  let distinct = 0;
  for (let i = 0; i < 286; i++) if (ll[i]) distinct++;
  for (let i = 0; i < 30; i++) if (dl[i]) distinct++;
  bits += 3 + 5 + 5 + 4 + 19 * 3 + distinct * 4 + 64;
  return bits;
}

function emitBlock(bw, parsed, from, to, litFreq, distFreq, isLast) {
  const kind = parsed.kind, lit = parsed.lit, dist = parsed.dist;
  const ll = huffLengths(litFreq, 15);
  const dl = huffLengths(distFreq, 15);
  // Exact fixed-Huffman bit cost of this block's symbols (+3 header bits).
  let fixedBits = 3;
  for (let i = from; i < to; i++) {
    if (kind[i] === 0) {
      const v = lit[i];
      fixedBits += v < 144 ? 8 : v < 256 ? 9 : v < 280 ? 7 : 8;
    } else {
      const ls = LEN_SYM[lit[i]], ds = DIST_SYM[dist[i]];
      fixedBits += (257 + ls < 280 ? 7 : 8) + LEN_EXTRA[ls] + 5 + DIST_EXTRA[ds];
    }
  }
  fixedBits += 7; // end-of-block symbol 256 in fixed Huffman
  // Dynamic header pieces (needed for the exact dynamic cost and emission).
  let nLit = 286;
  while (nLit > 257 && ll[nLit - 1] === 0) nLit--;
  let nDist = 30;
  while (nDist > 1 && dl[nDist - 1] === 0) nDist--;
  const lens = new Uint8Array(nLit + nDist);
  for (let i = 0; i < nLit; i++) lens[i] = ll[i];
  for (let i = 0; i < nDist; i++) lens[nLit + i] = dl[i];
  const clSyms = [];
  const clFreq = new Int32Array(19);
  let j = 0;
  while (j < lens.length) {
    const v = lens[j];
    let run = 1;
    while (j + run < lens.length && lens[j + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); clSyms.push(18, take - 11); clFreq[18]++; r -= take; }
      if (r >= 3) { clSyms.push(17, r - 3); clFreq[17]++; r = 0; }
      while (r > 0) { clSyms.push(0, 0); clFreq[0]++; r--; }
    } else {
      clSyms.push(v, 0); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); clSyms.push(16, take - 3); clFreq[16]++; r -= take; }
      while (r > 0) { clSyms.push(v, 0); clFreq[v]++; r--; }
    }
    j += run;
  }
  const clLen = huffLengths(clFreq, 7);
  const clCode = canonCodes(clLen);
  let nCl = 19;
  while (nCl > 4 && clLen[CL_ORDER[nCl - 1]] === 0) nCl--;
  // Exact dynamic bit cost: header + symbols + end block.
  let dynBits = 3 + 5 + 5 + 4 + 3 * nCl;
  for (let s = 0; s < clSyms.length; s += 2) {
    dynBits += clLen[clSyms[s]];
    if (clSyms[s] === 16) dynBits += 2;
    else if (clSyms[s] === 17) dynBits += 3;
    else if (clSyms[s] === 18) dynBits += 7;
  }
  for (let i = from; i < to; i++) {
    if (kind[i] === 0) dynBits += ll[lit[i]];
    else {
      const ls = LEN_SYM[lit[i]], ds = DIST_SYM[dist[i]];
      dynBits += ll[257 + ls] + LEN_EXTRA[ls] + dl[ds] + DIST_EXTRA[ds];
    }
  }
  dynBits += ll[256];
  if (fixedBits <= dynBits) {
    bw.put(isLast ? 1 : 0, 1);
    bw.put(1, 2); // fixed
    for (let i = from; i < to; i++) {
      if (kind[i] === 0) {
        const v = lit[i];
        if (v < 144) bw.put(revBits(0x30 + v, 8), 8);
        else if (v < 256) bw.put(revBits(0x190 + (v - 144), 9), 9);
        else if (v < 280) bw.put(revBits(v - 256, 7), 7);
        else bw.put(revBits(0xc0 + (v - 280), 8), 8);
      } else {
        const ls = LEN_SYM[lit[i]], ds = DIST_SYM[dist[i]];
        const sym = 257 + ls;
        if (sym < 280) bw.put(revBits(sym - 256, 7), 7);
        else bw.put(revBits(0xc0 + (sym - 280), 8), 8);
        if (LEN_EXTRA[ls]) bw.put(lit[i] - LEN_BASE[ls], LEN_EXTRA[ls]);
        bw.put(revBits(ds, 5), 5);
        if (DIST_EXTRA[ds]) bw.put(dist[i] - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    bw.put(0, 7); // end block 256: fixed code 0000000 (7 bits, value 0)
    return;
  }
  // Dynamic block.
  bw.put(isLast ? 1 : 0, 1);
  bw.put(2, 2);
  bw.put(nLit - 257, 5);
  bw.put(nDist - 1, 5);
  bw.put(nCl - 4, 4);
  for (let k = 0; k < nCl; k++) bw.put(clLen[CL_ORDER[k]], 3);
  for (let s = 0; s < clSyms.length; s += 2) {
    bw.put(clCode[clSyms[s]], clLen[clSyms[s]]);
    if (clSyms[s] === 16) bw.put(clSyms[s + 1], 2);
    else if (clSyms[s] === 17) bw.put(clSyms[s + 1], 3);
    else if (clSyms[s] === 18) bw.put(clSyms[s + 1], 7);
  }
  const litCode = canonCodes(ll);
  const distCode = canonCodes(dl);
  for (let i = from; i < to; i++) {
    if (kind[i] === 0) bw.put(litCode[lit[i]], ll[lit[i]]);
    else {
      const ls = LEN_SYM[lit[i]], ds = DIST_SYM[dist[i]];
      bw.put(litCode[257 + ls], ll[257 + ls]);
      if (LEN_EXTRA[ls]) bw.put(lit[i] - LEN_BASE[ls], LEN_EXTRA[ls]);
      bw.put(distCode[ds], dl[ds]);
      if (DIST_EXTRA[ds]) bw.put(dist[i] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.put(litCode[256], ll[256]);
}

// Fixed-Huffman codes are emitted MSB-first, so the writer (LSB-first) needs
// their bit-reversal; revBits does that.
function revBits(v, len) { let r = 0; for (let i = 0; i < len; i++) { r = (r << 1) | (v & 1); v >>>= 1; } return r; }

/** Compress `data` to a zlib stream. opts: {chainCap, blockSizes, iterations}. */
export function deflateOptimal(data, opts = {}) {
  const chainCap = opts.chainCap ?? 2048;
  const n = data.length;
  const finder = buildFinder(data, chainCap);
  const lazy = lazyParse(data, finder);
  // DP optimal parse, iterated: each pass's stats feed the next pass's cost
  // model. Frequencies are smoothed (+1) so symbols the lazy parse never
  // used still have a positive cost (otherwise the DP treats them as free).
  const iters = opts.iterations ?? 2;
  let parsed = lazy;
  const cache = {};
  // Window mask: match starts allowed near the lazy parse's symbol boundaries.
  const K = opts.window ?? 16;
  let windows = null;
  if (K !== null && K >= 0) {
    windows = new Uint8Array(n);
    let p = 0;
    for (let s = 0; s < lazy.kind.length; s++) {
      for (let d = -K; d <= K; d++) { const q = p + d; if (q >= 0 && q < n) windows[q] = 1; }
      p += lazy.kind[s] === 0 ? 1 : lazy.lit[s];
    }
  }
  // Exact-bit cost of a parse (single block, cheap proxy) for comparing starts.
  const costOf = (p) => {
    const { lf, df } = freqsOf(p, 0, p.kind.length);
    return exactBlockBits(lf, df);
  };
  if (iters > 0) {
    // Dual-start iteration 1, only when the raw byte distribution is very
    // skewed (one byte > 70%): the cost model from the lazy parse is
    // self-reinforcing (a match-heavy parse makes the dominant literal look
    // expensive, so the DP keeps using matches). Seeding the literal costs
    // from the RAW byte histogram breaks the loop — the dominant byte gets a
    // short code, so short runs become literals (zopfli's literal-heavy
    // parse). Try both starts, keep the better by exact cost. The second
    // pass reuses the find cache, so it costs only the DP loop.
    const lfN = new Int32Array(286), dfN = new Int32Array(30);
    for (let i = 0; i < 286; i++) lfN[i] = lazy.litFreq[i] + 1;
    for (let i = 0; i < 30; i++) dfN[i] = lazy.distFreq[i] + 1;
    const norm = optimalParse(data, finder, huffLengths(lfN, 15), huffLengths(dfN, 15), cache, windows);
    const rawFreq = new Int32Array(256);
    for (let i = 0; i < n; i++) rawFreq[data[i]]++;
    let topShare = 0;
    for (let b = 0; b < 256; b++) topShare = Math.max(topShare, rawFreq[b] / n);
    parsed = norm;
    if (topShare > 0.60) {
      const lfS = new Int32Array(286), dfS = new Int32Array(30);
      for (let b = 0; b < 256; b++) lfS[b] = rawFreq[b];
      lfS[256] = 1;
      for (let s = 257; s < 286; s++) lfS[s] = lazy.litFreq[s] + 1;
      for (let i = 0; i < 30; i++) dfS[i] = lazy.distFreq[i] + 1;
      const seed = optimalParse(data, finder, huffLengths(lfS, 15), huffLengths(dfS, 15), cache, windows);
      if (costOf(seed) < costOf(norm)) parsed = seed;
    }
    for (let it = 1; it < iters; it++) {
      const lf = new Int32Array(286), df = new Int32Array(30);
      for (let i = 0; i < 286; i++) lf[i] = parsed.litFreq[i] + 1;
      for (let i = 0; i < 30; i++) df[i] = parsed.distFreq[i] + 1;
      const ll = huffLengths(lf, 15);
      const dl = huffLengths(df, 15);
      parsed = optimalParse(data, finder, ll, dl, cache, windows);
    }
  }
  const totalSyms = parsed.kind.length;
  // Symbol objects per block are built lazily from the arrays.
  // Byte position of each symbol start (for block splitting).
  const pos = new Int32Array(totalSyms + 1);
  {
    let p = 0;
    for (let i = 0; i < totalSyms; i++) { pos[i] = p; p += parsed.kind[i] === 0 ? 1 : parsed.lit[i]; }
    pos[totalSyms] = p;
  }
  const blockSizes = opts.blockSizes ?? [65536, 131072, 262144, Infinity];
  let best = null;
  for (const bs of blockSizes) {
    // Split symbol indices into blocks by byte position.
    const bounds = [0];
    for (let i = 1; i < totalSyms; i++) if (pos[i] - pos[bounds[bounds.length - 1]] >= bs) bounds.push(i);
    bounds.push(totalSyms);
    let bits = 0;
    const blocks = [];
    for (let b = 0; b + 1 < bounds.length; b++) {
      const { lf, df } = freqsOf(parsed, bounds[b], bounds[b + 1]);
      blocks.push({ from: bounds[b], to: bounds[b + 1], lf, df });
      bits += exactBlockBits(lf, df);
    }
    if (best === null || bits < best.bits) best = { bits, blocks };
  }
  // Adaptive (hierarchical) splitting, same cost model.
  {
    const blocks = splitBlocks(parsed, pos);
    let bits = 0;
    for (const blk of blocks) bits += exactBlockBits(blk.lf, blk.df);
    if (bits < best.bits) best = { bits, blocks };
  }
  // Emit best blocks.
  const bw = new Bits(Math.max(4096, n >>> 2));
  if (opts.debug) console.error(`deflate: syms=${totalSyms} blocks=${best.blocks.length} estBits=${best.bits} estBytes=${(best.bits / 8).toFixed(1)}`);
  bw.put(0x78, 8); bw.put(0x9c, 8);
  // NOTE: zlib header bytes above are written LSB-first per byte; 0x78/0x9C as
  // raw bytes are correct because put() writes low bits first within a byte.
  for (let b = 0; b < best.blocks.length; b++) {
    const blk = best.blocks[b];
    emitBlock(bw, parsed, blk.from, blk.to, blk.lf, blk.df, b === best.blocks.length - 1);
  }
  const body = bw.finish();
  if (opts.debug) console.error(`deflate: bitsWritten=${bw.written} bodyBytes=${body.length}`);
  const out = new Uint8Array(body.length + 4);
  out.set(body);
  const ad = adler32(data);
  out[body.length] = (ad >>> 24) & 255; out[body.length + 1] = (ad >>> 16) & 255; out[body.length + 2] = (ad >>> 8) & 255; out[body.length + 3] = ad & 255;
  return out;
}

// Test/profile exports (not used by main.ts).
export { buildFinder, lazyParse, optimalParse, huffLengths, freqsOf, exactBlockBits, splitBlocks };
