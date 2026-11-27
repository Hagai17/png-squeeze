// A self-contained deflate compressor (RFC 1951) with a zlib wrapper, written
// for the filtered scanline data this entry produces. It parses with hash
// chains, scores matches by the bit costs of the stream's own Huffman tables
// (re-estimated between passes), then chooses block split points by dynamic
// programming over exact per-block costs. All work is bounded by fixed counts
// — never by the clock — so the output is a pure function of the input bytes.

// ---------------------------------------------------------------------------
// Deflate's length and distance code tables (RFC 1951 section 3.2.5).
// ---------------------------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE_OF = new Int16Array(259);
const LEN_EXTRA_OF = new Int16Array(259);
for (let c = 0; c < 29; c++) {
  const hi = c === 28 ? 258 : LEN_BASE[c + 1] - 1;
  for (let len = LEN_BASE[c]; len <= hi; len++) {
    LEN_CODE_OF[len] = 257 + c;
    LEN_EXTRA_OF[len] = len - LEN_BASE[c];
  }
}
const DIST_CODE_OF = new Int16Array(32769);
const DIST_EXTRA_OF = new Int16Array(32769);
for (let c = 0; c < 30; c++) {
  const hi = c === 29 ? 32768 : DIST_BASE[c + 1] - 1;
  for (let d = DIST_BASE[c]; d <= hi; d++) {
    DIST_CODE_OF[d] = c;
    DIST_EXTRA_OF[d] = d - DIST_BASE[c];
  }
}

// ---------------------------------------------------------------------------
// Length-limited Huffman code lengths by package-merge: the counts' optimal
// lengths with no length over maxBits. Returns a Uint8Array over the alphabet.
// ---------------------------------------------------------------------------
function huffmanLengths(counts, maxBits) {
  const size = counts.length;
  const lengths = new Uint8Array(size);
  const used = [];
  for (let s = 0; s < size; s++) if (counts[s] > 0) used.push(s);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  used.sort((a, b) => counts[a] - counts[b] || a - b);
  // Items are [weight, symbol list]; leaves first, then packages of pairs.
  let leaves = used.map((s) => [counts[s], [s]]);
  let list = leaves;
  for (let level = 1; level < maxBits; level++) {
    const packages = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      packages.push([list[i][0] + list[i + 1][0], list[i][1].concat(list[i + 1][1])]);
    }
    // Merge leaves and packages by weight (stable, leaves ahead on ties).
    const merged = [];
    let a = 0;
    let b = 0;
    while (a < leaves.length || b < packages.length) {
      if (b >= packages.length || (a < leaves.length && leaves[a][0] <= packages[b][0])) merged.push(leaves[a++]);
      else merged.push(packages[b++]);
    }
    list = merged;
  }
  const take = 2 * used.length - 2;
  for (let i = 0; i < take && i < list.length; i++) {
    for (const s of list[i][1]) lengths[s]++;
  }
  return lengths;
}

/** If the lengths describe an incomplete code, shorten deepest symbols until it is complete. */
function ensureComplete(lengths) {
  let kraft = 0;
  let maxLen = 0;
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) {
      kraft += 2 ** -lengths[i];
      if (lengths[i] > maxLen) maxLen = lengths[i];
    }
  }
  while (kraft < 1 - 1e-12) {
    // Find a deepest symbol and shorten it by one bit (raises the Kraft sum).
    let at = -1;
    for (let i = 0; i < lengths.length; i++) if (lengths[i] === maxLen) { at = i; break; }
    if (at === -1 || maxLen <= 1) break;
    lengths[at]--;
    kraft += 2 ** -maxLen;
    // A new deepest may now be maxLen-1 for the next deficit step; recompute when drained.
    let any = false;
    for (let i = 0; i < lengths.length; i++) if (lengths[i] === maxLen) { any = true; break; }
    if (!any) maxLen--;
  }
  return lengths;
}

/** Canonical codes for a length array: returns [revCodes, lengths] with bit-reversed codes ready to write. */
function canonicalCodes(lengths) {
  const maxBits = 15;
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const len = lengths[s];
    if (len === 0) continue;
    const c = nextCode[len]++;
    // Reverse the bits so the writer can emit LSB-first.
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((c >>> i) & 1);
    codes[s] = rev;
  }
  return codes;
}

// ---------------------------------------------------------------------------
// Bit writer.
// ---------------------------------------------------------------------------
class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  bits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  finish() {
    this.align();
    return Uint8Array.from(this.bytes);
  }
}

// ---------------------------------------------------------------------------
// LZ77 matching over hash chains.
// ---------------------------------------------------------------------------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 1024;
const GOOD_LEN = 32;

function hashOf(data, i) {
  const v = (data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2];
  return (v * 2654435761) >>> (32 - HASH_BITS) & (HASH_SIZE - 1);
}

function matchLength(data, i, j, max) {
  let len = 0;
  // Compare in 4-byte words first when both sides are word-aligned enough to
  // read safely, then finish byte by byte.
  while (len + 4 <= max) {
    if (
      data[j + len] !== data[i + len] ||
      data[j + len + 1] !== data[i + len + 1] ||
      data[j + len + 2] !== data[i + len + 2] ||
      data[j + len + 3] !== data[i + len + 3]
    ) break;
    len += 4;
  }
  while (len < max && data[j + len] === data[i + len]) len++;
  return len;
}

class Matcher {
  constructor(data) {
    this.data = data;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(data.length);
    this.inserted = 0;
  }
  /** Insert every position before i (positions are inserted once, in order). */
  insertUpTo(i) {
    const { data, head, prev } = this;
    while (this.inserted < i) {
      const p = this.inserted;
      if (p + 2 < data.length) {
        const h = hashOf(data, p);
        prev[p] = head[h];
        head[h] = p;
      }
      this.inserted++;
    }
  }
  /**
   * The matches worth considering at i: the record lengths along the hash
   * chain (each longer than every nearer match), as parallel lens/dists in
   * `out`. Nearer matches come first, so a later candidate is kept only when
   * it reaches further than every cheaper one before it.
   */
  bestMatches(i, out) {
    const { data, head, prev } = this;
    const n = data.length;
    const maxLen = Math.min(258, n - i);
    out.count = 0;
    if (maxLen < 3 || i === 0) return out;
    let left = MAX_CHAIN;
    let bestLen = 2;
    let j = head[hashOf(data, i)];
    while (j !== -1 && left > 0) {
      left--;
      const dist = i - j;
      if (dist > 32768) break;
      // Quick reject: a candidate whose byte at bestLen differs cannot beat
      // the best length already found, so it can never set a new record.
      if (bestLen >= 3 && bestLen < maxLen && data[j + bestLen] !== data[i + bestLen]) {
        j = prev[j];
        continue;
      }
      const len = matchLength(data, i, j, maxLen);
      if (len >= 3 && len > bestLen) {
        bestLen = len;
        if (out.count < out.lens.length) {
          out.lens[out.count] = len;
          out.dists[out.count] = dist;
          out.count++;
        }
        if (bestLen >= maxLen) break;
      }
      j = prev[j];
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Parsing. Tokens land in parallel arrays; a token is a literal when its
// length is 0, else a match of (len, dist).
// ---------------------------------------------------------------------------
function newTokenStore(n) {
  return {
    count: 0,
    lit: new Int32Array(n),
    len: new Uint16Array(n),
    dist: new Uint16Array(n),
    pos: new Int32Array(n + 1),
  };
}

function greedyParse(data, matcher, tokens) {
  const n = data.length;
  tokens.count = 0;
  let i = 0;
  const scratch = { count: 0, lens: new Int32Array(12), dists: new Int32Array(12) };
  // Flat seed costs: a literal is 8 bits, a length code 9 plus its extra
  // bits, a distance code 5 plus its extra bits.
  const litPrefix = new Float64Array(n + 1);
  for (let k = 0; k < n; k++) litPrefix[k + 1] = litPrefix[k] + 8;
  const flatLen = new Float64Array(259);
  for (let len = 3; len <= 258; len++) flatLen[len] = 9 + LEN_EXTRA[LEN_CODE_OF[len] - 257];
  const flatDist = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) flatDist[d] = 5 + DIST_EXTRA[DIST_CODE_OF[d]];
  while (i < n) {
    matcher.insertUpTo(i);
    matcher.bestMatches(i, scratch);
    const best = pickBest(scratch, i, litPrefix, flatLen, flatDist);
    const t = tokens.count++;
    tokens.pos[t] = i;
    if (best !== null) {
      tokens.lit[t] = -1;
      tokens.len[t] = best.len;
      tokens.dist[t] = best.dist;
      i += best.len;
    } else {
      tokens.lit[t] = data[i];
      tokens.len[t] = 0;
      tokens.dist[t] = 0;
      i += 1;
    }
  }
  tokens.pos[tokens.count] = n;
  return tokens;
}

/** Bit costs (in bits, fractional) for literals, lengths and distances from token histograms. */
function costsFromTokens(tokens) {
  const litCounts = new Uint32Array(288);
  const distCounts = new Uint32Array(30);
  for (let t = 0; t < tokens.count; t++) {
    if (tokens.len[t] === 0) litCounts[tokens.lit[t]]++;
    else {
      litCounts[LEN_CODE_OF[tokens.len[t]]]++;
      distCounts[DIST_CODE_OF[tokens.dist[t]]]++;
    }
  }
  litCounts[256] = 1;
  const litLen = ensureComplete(huffmanLengths(litCounts, 15));
  const distLen = ensureComplete(huffmanLengths(distCounts, 15));
  const litBits = new Float64Array(256);
  for (let s = 0; s < 256; s++) litBits[s] = litLen[s] > 0 ? litLen[s] : 13;
  const lenBits = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const code = LEN_CODE_OF[len];
    lenBits[len] = (litLen[code] > 0 ? litLen[code] : 13) + LEN_EXTRA[code - 257];
  }
  const distBits = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const code = DIST_CODE_OF[d];
    distBits[d] = (distLen[code] > 0 ? distLen[code] : 13) + DIST_EXTRA[code];
  }
  return { litBits, lenBits, distBits };
}

function costParse(data, matcher, costs, tokens) {
  const n = data.length;
  const { litBits, lenBits, distBits } = costs;
  const litPrefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) litPrefix[i + 1] = litPrefix[i] + litBits[data[i]];
  tokens.count = 0;
  const scratch = { count: 0, lens: new Int32Array(12), dists: new Int32Array(12) };
  let i = 0;
  let pending = null; // best match at the current position, carried over a lazy step
  while (i < n) {
    matcher.insertUpTo(i);
    let cur = pending;
    if (cur === null) {
      matcher.bestMatches(i, scratch);
      cur = pickBest(scratch, i, litPrefix, lenBits, distBits);
    }
    pending = null;
    if (cur !== null && i + 1 < n) {
      // Lazy step: if the next position starts a strictly better bargain,
      // emit a literal here and take the match there instead.
      matcher.insertUpTo(i + 1);
      matcher.bestMatches(i + 1, scratch);
      const nxt = pickBest(scratch, i + 1, litPrefix, lenBits, distBits);
      if (nxt !== null && nxt.score > cur.score + litBits[data[i]]) {
        emitLiteral(tokens, data, i);
        pending = nxt;
        i += 1;
        continue;
      }
    }
    if (cur !== null) {
      const t = tokens.count++;
      tokens.pos[t] = i;
      tokens.lit[t] = -1;
      tokens.len[t] = cur.len;
      tokens.dist[t] = cur.dist;
      i += cur.len;
    } else {
      emitLiteral(tokens, data, i);
      i += 1;
    }
  }
  tokens.pos[tokens.count] = n;
  return tokens;
}

function emitLiteral(tokens, data, i) {
  const t = tokens.count++;
  tokens.pos[t] = i;
  tokens.lit[t] = data[i];
  tokens.len[t] = 0;
  tokens.dist[t] = 0;
}

/** The match with the best bit saving at i, or null when no match pays for itself. */
function pickBest(scratch, i, litPrefix, lenBits, distBits) {
  let best = null;
  for (let s = 0; s < scratch.count; s++) {
    const len = scratch.lens[s];
    const dist = scratch.dists[s];
    const score = (litPrefix[i + len] - litPrefix[i]) - (lenBits[len] + distBits[dist]);
    if (score > 0 && (best === null || score > best.score)) best = { len, dist, score };
  }
  return best;
}

// ---------------------------------------------------------------------------
// Block encoding. A segment of tokens becomes one deflate block; its exact
// cost (header included) is computable before anything is written.
// ---------------------------------------------------------------------------
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const FIXED_LIT_LEN = (() => {
  const l = new Uint8Array(288);
  for (let s = 0; s < 288; s++) l[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return l;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

/** Run-length encode a code-length sequence: returns [symbol, extraValue] pairs. */
function rleLengths(seq) {
  const out = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    i += run;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        out.push([18, take]);
        run -= take;
      }
      if (run >= 3) {
        out.push([17, run]);
        run = 0;
      }
      while (run-- > 0) out.push([0, 0]);
    } else {
      out.push([v, 0]);
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        out.push([16, take]);
        run -= take;
      }
      while (run-- > 0) out.push([v, 0]);
    }
  }
  return out;
}

/** The dynamic-table header plan for a segment: lengths, RLE stream and its bit cost. */
function dynamicPlan(litLen, distLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let s = 0; s < hlit; s++) seq.push(litLen[s]);
  for (let s = 0; s < hdist; s++) seq.push(distLen[s]);
  const rle = rleLengths(seq);
  const clCounts = new Uint32Array(19);
  for (const [sym] of rle) clCounts[sym]++;
  const clLen = ensureComplete(huffmanLengths(clCounts, 7));
  // The transmitted CL lengths, in the permutation order, trailing zeros cut.
  let hclc = 19;
  while (hclc > 4 && clLen[CL_ORDER[hclc - 1]] === 0) hclc--;
  let headerBits = 14 + 5 + 5 + 4 + hclc * 3;
  for (const [sym, extra] of rle) {
    headerBits += clLen[sym] + (sym === 16 ? 2 : sym === 17 ? 3 : sym === 18 ? 7 : 0);
  }
  return { hlit, hdist, hclc, rle, clLen, headerBits };
}

function segmentHistograms(tokens, from, to) {
  const litCounts = new Uint32Array(288);
  const distCounts = new Uint32Array(30);
  for (let t = from; t < to; t++) {
    if (tokens.len[t] === 0) litCounts[tokens.lit[t]]++;
    else {
      litCounts[LEN_CODE_OF[tokens.len[t]]]++;
      distCounts[DIST_CODE_OF[tokens.dist[t]]]++;
    }
  }
  litCounts[256] = 1;
  return { litCounts, distCounts };
}

function bodyBits(tokens, from, to, litLen, distLen) {
  let bits = litLen[256];
  for (let t = from; t < to; t++) {
    if (tokens.len[t] === 0) bits += litLen[tokens.lit[t]];
    else {
      const lc = LEN_CODE_OF[tokens.len[t]];
      const dc = DIST_CODE_OF[tokens.dist[t]];
      bits += litLen[lc] + LEN_EXTRA[lc - 257] + distLen[dc] + DIST_EXTRA[dc];
    }
  }
  return bits;
}

/** The cheapest encoding plan for one segment: {kind: 'dyn'|'fixed', bits, ...}. */
function segmentPlan(tokens, from, to) {
  const { litCounts, distCounts } = segmentHistograms(tokens, from, to);
  const litLen = ensureComplete(huffmanLengths(litCounts, 15));
  const distLen = ensureComplete(huffmanLengths(distCounts, 15));
  const dyn = dynamicPlan(litLen, distLen);
  const dynBits = 3 + dyn.headerBits + bodyBits(tokens, from, to, litLen, distLen);
  const fixedBits = 3 + bodyBits(tokens, from, to, FIXED_LIT_LEN, FIXED_DIST_LEN);
  if (dynBits <= fixedBits) return { kind: 'dyn', bits: dynBits, litLen, distLen, dyn };
  return { kind: 'fixed', bits: fixedBits, litLen: FIXED_LIT_LEN, distLen: FIXED_DIST_LEN, dyn: null };
}

function writeBlock(w, tokens, from, to, plan, isLast) {
  const litCodes = canonicalCodes(plan.litLen);
  const distCodes = canonicalCodes(plan.distLen);
  w.bits(isLast ? 1 : 0, 1);
  if (plan.kind === 'fixed') {
    w.bits(1, 2);
  } else {
    w.bits(2, 2);
    const { hlit, hdist, hclc, rle, clLen } = plan.dyn;
    w.bits(hlit - 257, 5);
    w.bits(hdist - 1, 5);
    w.bits(hclc - 4, 4);
    const clCodes = canonicalCodes(clLen);
    for (let i = 0; i < hclc; i++) w.bits(clLen[CL_ORDER[i]], 3);
    for (const [sym, extra] of rle) {
      w.bits(clCodes[sym], clLen[sym]);
      if (sym === 16) w.bits(extra - 3, 2);
      else if (sym === 17) w.bits(extra - 3, 3);
      else if (sym === 18) w.bits(extra - 11, 7);
    }
  }
  const litLen = plan.litLen;
  const distLen = plan.distLen;
  for (let t = from; t < to; t++) {
    if (tokens.len[t] === 0) {
      const s = tokens.lit[t];
      w.bits(litCodes[s], litLen[s]);
    } else {
      const len = tokens.len[t];
      const lc = LEN_CODE_OF[len];
      w.bits(litCodes[lc], litLen[lc]);
      if (LEN_EXTRA[lc - 257] > 0) w.bits(LEN_EXTRA_OF[len], LEN_EXTRA[lc - 257]);
      const dist = tokens.dist[t];
      const dc = DIST_CODE_OF[dist];
      w.bits(distCodes[dc], distLen[dc]);
      if (DIST_EXTRA[dc] > 0) w.bits(DIST_EXTRA_OF[dist], DIST_EXTRA[dc]);
    }
  }
  w.bits(litCodes[256], litLen[256]);
}

// ---------------------------------------------------------------------------
// Adler-32 and the top-level entry: bytes in, zlib stream out.
// ---------------------------------------------------------------------------
function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Compress `data` (the filtered scanlines of one image) into a zlib stream.
 * `rowBytes` is the filtered row size (stride + 1) and only guides where
 * block split points may fall.
 */
export function deflate(data, rowBytes) {
  const n = data.length;
  const tokens = newTokenStore(n);
  greedyParse(data, new Matcher(data), tokens);
  // Three cost-estimated parses: each re-reads the previous parse's symbol
  // statistics, and the sizes settle well before the third is done.
  for (let pass = 0; pass < 3; pass++) {
    const costs = costsFromTokens(tokens);
    costParse(data, new Matcher(data), costs, tokens);
  }

  // Candidate split points: token indices nearest to multiples of 90 rows.
  const rowsPerBlock = 30;
  const points = [0];
  if (rowBytes > 0) {
    const span = rowsPerBlock * rowBytes;
    for (let at = span; at < n; at += span) {
      // First token starting at or after `at`.
      let lo = 0;
      let hi = tokens.count;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tokens.pos[mid] < at) lo = mid + 1;
        else hi = mid;
      }
      if (lo > points[points.length - 1] && lo < tokens.count) points.push(lo);
    }
  }
  points.push(tokens.count);

  // Dynamic programming over split points with exact segment costs.
  const m = points.length;
  const planCache = new Map();
  const planFor = (a, b) => {
    const key = a * (tokens.count + 1) + b;
    let p = planCache.get(key);
    if (p === undefined) {
      p = segmentPlan(tokens, points[a], points[b]);
      planCache.set(key, p);
    }
    return p;
  };
  const dp = new Float64Array(m).fill(Infinity);
  const back = new Int32Array(m).fill(-1);
  dp[0] = 0;
  for (let b = 1; b < m; b++) {
    for (let a = 0; a < b; a++) {
      const total = dp[a] + planFor(a, b).bits;
      if (total < dp[b]) {
        dp[b] = total;
        back[b] = a;
      }
    }
  }
  const cuts = [];
  for (let b = m - 1; b > 0; b = back[b]) cuts.push([back[b], b]);
  cuts.reverse();

  const w = new BitWriter();
  w.bits(0x78, 8);
  w.bits(0xda, 8);
  cuts.forEach(([a, b], idx) => {
    writeBlock(w, tokens, points[a], points[b], planFor(a, b), idx === cuts.length - 1);
  });
  const body = w.finish();
  const out = new Uint8Array(body.length + 4);
  out.set(body, 0);
  new DataView(out.buffer).setUint32(body.length, adler32(data));
  return out;
}
