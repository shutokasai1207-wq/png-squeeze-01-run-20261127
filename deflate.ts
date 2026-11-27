// deflate.ts — a from-scratch DEFLATE encoder (RFC 1951) built around an
// optimal-parse dynamic program: hash chains propose matches, the DP prices
// every token with the block's own Huffman code lengths, and each block is
// emitted in whichever of fixed-Huffman, dynamic-Huffman or stored form
// costs the fewest bits. Everything is a pure function of the input bytes —
// no clock, no randomness — so two runs produce identical streams.

import { adler32 } from "./pngio.ts";

// ---------------------------------------------------------------------------
// Length and distance code tables (RFC 1951 section 3.2.5).

export const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
];
export const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
];
export const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513,
  769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
export const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10,
  11, 11, 12, 12, 13, 13,
];

/** Index into LEN_BASE for a match length of 3..258. */
export function lenCodeIndex(len: number): number {
  let lo = 0;
  let hi = LEN_BASE.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Index into DIST_BASE for a distance of 1..32768. */
export function distCodeIndex(dist: number): number {
  let lo = 0;
  let hi = DIST_BASE.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// Bit writer: deflate packs bits least-significant first.

export class BitWriter {
  private buf: Uint8Array;
  private at = 0; // byte position
  private bitBuf = 0;
  private bitLen = 0;

  constructor(capacity: number) {
    this.buf = new Uint8Array(Math.max(64, capacity));
  }

  private grow(need: number): void {
    if (this.at + need <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (this.at + need > size) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.at));
    this.buf = next;
  }

  /** Write `count` low bits of `value`, least significant bit first. */
  bits(value: number, count: number): void {
    this.bitBuf |= value << this.bitLen;
    this.bitLen += count;
    while (this.bitLen >= 8) {
      this.grow(1);
      this.buf[this.at++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitLen -= 8;
    }
  }

  /** Write raw bytes; only valid on a byte boundary (stored blocks). */
  bytes(data: Uint8Array): void {
    if (this.bitLen !== 0) throw new Error("bytes() off a byte boundary");
    this.grow(data.length);
    this.buf.set(data, this.at);
    this.at += data.length;
  }

  /** Pad the current partial byte with zero bits (stored-block header). */
  align(): void {
    if (this.bitLen > 0) {
      this.grow(1);
      this.buf[this.at++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitLen = 0;
    }
  }

  /** Pad to a byte boundary with zero bits and return the stream. */
  finish(): Uint8Array {
    if (this.bitLen > 0) {
      this.grow(1);
      this.buf[this.at++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitLen = 0;
    }
    return this.buf.slice(0, this.at);
  }

  /** Current size in bits, for cost accounting while a block is priced. */
  get bitLength(): number {
    return this.at * 8 + this.bitLen;
  }
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | ((code >> i) & 1);
  }
  return r;
}

/**
 * Canonical Huffman codes for a length table, returned bit-reversed so the
 * bit writer can emit them with its plain LSB-first write. Symbols with
 * length 0 get code 0 and are never emitted.
 */
export function canonicalCodes(lengths: Uint8Array): Int32Array {
  const maxLen = 15;
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) blCount[lengths[i]]++;
  }
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const len = lengths[s];
    if (len > 0) {
      codes[s] = reverseBits(nextCode[len]++, len);
    }
  }
  return codes;
}

// ---------------------------------------------------------------------------
// Length-limited Huffman code lengths.
//
// Strategy: build a true Huffman tree; if its depths fit the limit, use
// them. Otherwise clamp the depths to the limit and repair the Kraft sum
// back to exactly 1 by lengthening cheap codes (when the sum overflows) and
// shortening dear ones (when it falls short). If the repair cannot land on
// exactly 1, fall back to a balanced length multiset, which always can.
// The result, for two or more used symbols, is a complete code: Kraft sum
// exactly 1 and no length above the limit. A single used symbol is paired
// with a dummy so the table still holds two codes of length 1.

/** Balanced length multiset for `n` symbols: complete by construction. */
function balancedLengths(n: number, out: number[]): void {
  // Lengths L-1 and L with L = ceil(log2(n)): 2^L - n codes at L-1 and
  // 2n - 2^L codes at L. Kraft: (2^L - n)/2^(L-1) + (2n - 2^L)/2^L = 1.
  let L = 0;
  while ((1 << L) < n) L++;
  if (L === 0) L = 1;
  const atShort = (1 << L) - n;
  for (let i = 0; i < n; i++) out.push(i < atShort ? L - 1 : L);
  // n a power of two gives atShort == n and every length L-1: still exact.
  if (out[0] === 0) for (let i = 0; i < n; i++) out[i] = 1;
}

/** Depths of a Huffman tree over the used symbols of `freq`. */
function huffmanDepths(freq: Uint32Array, used: number[]): number[] {
  const n = used.length;
  // Node arrays: leaves 0..n-1 in `used` order, internal nodes after.
  const weight: number[] = used.map((s) => freq[s]);
  const depth: number[] = new Array(n).fill(0);
  const parent: number[] = new Array(2 * n).fill(-1);
  const isLeaf: boolean[] = new Array(2 * n).fill(false);
  for (let i = 0; i < n; i++) isLeaf[i] = true;

  // Small binary heap of node ids keyed by (weight, depth).
  const heap: number[] = [];
  const less = (a: number, b: number): boolean =>
    weight[a] !== weight[b] ? weight[a] < weight[b] : depth[a] < depth[b];
  const push = (v: number): void => {
    heap.push(v);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      [heap[i], heap[p]] = [heap[p], heap[i]];
      i = p;
    }
  };
  const pop = (): number => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m], heap[i]];
        i = m;
      }
    }
    return top;
  };

  for (let i = 0; i < n; i++) push(i);
  let nodes = n;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    const id = nodes++;
    weight[id] = weight[a] + weight[b];
    depth[id] = Math.max(depth[a], depth[b]) + 1;
    parent[a] = id;
    parent[b] = id;
    push(id);
  }
  const depths = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    let d = 0;
    let p = i;
    while (parent[p] !== -1) {
      d++;
      p = parent[p];
    }
    depths[i] = d;
  }
  return depths;
}

/**
 * Code lengths for `freq` with no length above `maxLen`. Symbols with zero
 * frequency get length 0, except that a table with a single used symbol
 * gains a dummy second symbol so it holds two codes.
 */
export function limitedLengths(
  freq: Uint32Array,
  maxLen: number,
): Uint8Array {
  const lengths = new Uint8Array(freq.length);
  const used: number[] = [];
  for (let s = 0; s < freq.length; s++) if (freq[s] > 0) used.push(s);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    const only = used[0];
    lengths[only] = 1;
    const dummy = only === 0 ? 1 : 0;
    lengths[dummy] = 1;
    return lengths;
  }

  // Work on (symbol, freq, len) triples, most frequent first.
  const triples = used.map((s, i) => ({
    sym: s,
    freq: freq[s],
    len: 0,
    ord: i,
  }));
  const depths = huffmanDepths(freq, used);
  triples.forEach((t, i) => (t.len = depths[i]));
  triples.sort((a, b) => b.freq - a.freq || a.sym - b.sym);

  const unit = 1 << maxLen; // Kraft target in units of 2^-maxLen
  const kraft = (): number => {
    let k = 0;
    for (const t of triples) k += 1 << (maxLen - t.len);
    return k;
  };

  let lens: number[] | null = null;
  if (triples.every((t) => t.len <= maxLen)) {
    lens = triples.map((t) => t.len);
  } else {
    for (const t of triples) if (t.len > maxLen) t.len = maxLen;
    // Repair: nudge lengths until the Kraft sum is exactly the target.
    for (let iter = 0; iter < 100000; iter++) {
      const k = kraft();
      if (k === unit) break;
      if (k > unit) {
        // Lengthen the cheapest code whose step does not overshoot the
        // excess by more than necessary; prefer a step that fits inside it.
        const excess = k - unit;
        let pick: (typeof triples)[number] | null = null;
        let pickStep = Infinity;
        for (const t of triples) {
          if (t.len >= maxLen) continue;
          const step = 1 << (maxLen - t.len - 1); // Kraft drop on +1 length
          if (step <= excess && step < pickStep) {
            pick = t;
            pickStep = step;
          }
        }
        if (pick === null) {
          // Every step overshoots: take the smallest step available.
          let bestStep = Infinity;
          for (const t of triples) {
            if (t.len >= maxLen) continue;
            const step = 1 << (maxLen - t.len - 1);
            if (step < bestStep) {
              bestStep = step;
              pick = t;
            }
          }
        }
        if (pick === null) break; // cannot move: fall back below
        pick.len++;
      } else {
        // Shorten the dearest code whose step fits the deficit.
        const deficit = unit - k;
        let pick: (typeof triples)[number] | null = null;
        let pickStep = -1;
        for (const t of triples) {
          if (t.len <= 1) continue;
          const step = 1 << (maxLen - t.len); // Kraft gain on -1 length
          if (step <= deficit && step > pickStep) {
            pick = t;
            pickStep = step;
          }
        }
        if (pick === null) break; // no single step fits: fall back below
        pick.len--;
      }
    }
    if (kraft() === unit) lens = triples.map((t) => t.len);
  }

  if (lens === null) {
    const balanced: number[] = [];
    balancedLengths(triples.length, balanced);
    balanced.sort((a, b) => a - b);
    lens = balanced;
  }
  // Assign the shortest lengths to the most frequent symbols.
  const sorted = [...lens].sort((a, b) => a - b);
  triples.forEach((t, i) => {
    lengths[t.sym] = sorted[i];
  });
  return lengths;
}

// ---------------------------------------------------------------------------
// Block emission.

const CLEN_ORDER = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

interface RleItem {
  sym: number; // 0..18
  extra: number; // extra-bits value (repeat count offset already applied)
  extraBits: number;
}

/**
 * Run-length encode a code-length sequence. Symbol 16 repeats the previous
 * length 3-6 times, 17 repeats zero 3-10 times, 18 repeats zero 11-138
 * times. The index always advances by the full run a repeat consumed —
 * the classic bug here is to advance past only the first symbol and then
 * re-encode the repeated lengths as fresh literals.
 */
export function rleEncodeLengths(seq: Uint8Array): RleItem[] {
  const items: RleItem[] = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        let take = Math.min(left, 138);
        if (left - take === 1 || left - take === 2) take -= 11 - (left - take);
        items.push({ sym: 18, extra: take - 11, extraBits: 7 });
        left -= take;
      }
      if (left >= 3) {
        items.push({ sym: 17, extra: left - 3, extraBits: 3 });
        left = 0;
      }
      while (left > 0) {
        items.push({ sym: 0, extra: 0, extraBits: 0 });
        left--;
      }
      i += run;
    } else {
      items.push({ sym: v, extra: 0, extraBits: 0 });
      let left = run - 1;
      while (left >= 3) {
        let take = Math.min(left, 6);
        if (left - take === 1 || left - take === 2) take -= 3 - (left - take);
        items.push({ sym: 16, extra: take - 3, extraBits: 2 });
        left -= take;
      }
      while (left > 0) {
        items.push({ sym: v, extra: 0, extraBits: 0 });
        left--;
      }
      i += run;
    }
  }
  return items;
}

/** A priced dynamic header: everything needed to emit or to cost it. */
export interface DynHeader {
  hlit: number; // literal/length lengths transmitted (257..286)
  hdist: number; // distance lengths transmitted (1..30)
  clenLengths: Uint8Array; // 19 code-length code lengths
  items: RleItem[];
  headerBits: number;
}

export function planDynamicHeader(
  litLengths: Uint8Array,
  distLengths: Uint8Array,
): DynHeader {
  let hlit = 257;
  for (let i = litLengths.length - 1; i >= 257; i--) {
    if (litLengths[i] > 0) {
      hlit = i + 1;
      break;
    }
  }
  let hdist = 1;
  for (let i = distLengths.length - 1; i >= 1; i--) {
    if (distLengths[i] > 0) {
      hdist = i + 1;
      break;
    }
  }
  const seq = new Uint8Array(hlit + hdist);
  seq.set(litLengths.subarray(0, hlit), 0);
  seq.set(distLengths.subarray(0, hdist), hlit);
  const items = rleEncodeLengths(seq);

  const clenFreq = new Uint32Array(19);
  for (const it of items) clenFreq[it.sym]++;
  const clenLengths = limitedLengths(clenFreq, 7);

  // HCLEN transmits the code-length lengths in CLEN_ORDER, trailing zeros
  // trimmed, at least 4 entries.
  let hclen = 4;
  for (let i = CLEN_ORDER.length - 1; i >= 4; i--) {
    if (clenLengths[CLEN_ORDER[i]] > 0) {
      hclen = i + 1;
      break;
    }
  }
  let headerBits = 5 + 5 + 4 + hclen * 3;
  for (const it of items) {
    headerBits += clenLengths[it.sym] + it.extraBits;
  }
  return { hlit, hdist, clenLengths, items, headerBits };
}

function emitDynamicHeader(w: BitWriter, plan: DynHeader): void {
  w.bits(plan.hlit - 257, 5);
  w.bits(plan.hdist - 1, 5);
  let hclen = 4;
  for (let i = CLEN_ORDER.length - 1; i >= 4; i--) {
    if (plan.clenLengths[CLEN_ORDER[i]] > 0) {
      hclen = i + 1;
      break;
    }
  }
  w.bits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) {
    w.bits(plan.clenLengths[CLEN_ORDER[i]], 3);
  }
  const codes = canonicalCodes(plan.clenLengths);
  for (const it of plan.items) {
    w.bits(codes[it.sym], plan.clenLengths[it.sym]);
    if (it.extraBits > 0) w.bits(it.extra, it.extraBits);
  }
}

/** Walk a parse's choices and emit its tokens plus the end-of-block code. */
function emitTokens(
  w: BitWriter,
  data: Uint8Array,
  choiceLen: Uint16Array,
  choiceDist: Uint16Array,
  litLengths: Uint8Array,
  distLengths: Uint8Array,
): void {
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  const n = data.length;
  let i = 0;
  while (i < n) {
    const len = choiceLen[i];
    if (len === 1) {
      const s = data[i];
      w.bits(litCodes[s], litLengths[s]);
      i++;
    } else {
      const li = lenCodeIndex(len);
      const sym = 257 + li;
      w.bits(litCodes[sym], litLengths[sym]);
      if (LEN_EXTRA[li] > 0) w.bits(len - LEN_BASE[li], LEN_EXTRA[li]);
      const dist = choiceDist[i];
      const di = distCodeIndex(dist);
      w.bits(distCodes[di], distLengths[di]);
      if (DIST_EXTRA[di] > 0) w.bits(dist - DIST_BASE[di], DIST_EXTRA[di]);
      i += len;
    }
  }
  w.bits(litCodes[256], litLengths[256]);
}

/** Emit data as stored (uncompressed) sub-blocks of at most 65535 bytes. */
function emitStored(w: BitWriter, data: Uint8Array, final: boolean): void {
  let at = 0;
  for (;;) {
    const take = Math.min(65535, data.length - at);
    const last = final && at + take === data.length;
    w.bits(last ? 1 : 0, 1);
    w.bits(0, 2); // BTYPE = stored
    w.align();
    const header = new Uint8Array(4);
    header[0] = take & 0xff;
    header[1] = (take >> 8) & 0xff;
    header[2] = ~take & 0xff;
    header[3] = (~take >> 8) & 0xff;
    w.bytes(header);
    w.bytes(data.subarray(at, at + take));
    at += take;
    if (last || at >= data.length) break;
  }
}

/** Exact bit cost of emitting `length` bytes as stored sub-blocks. */
function storedCostBits(length: number): number {
  if (length === 0) return 3 + 5 + 32; // header bits + pad + LEN/NLEN
  const pieces = Math.ceil(length / 65535);
  // Per piece: 3 header bits + at most 7 pad bits + 32 LEN/NLEN bits.
  // The pad depends on stream position; 7 is the worst case, and stored
  // only ever wins on incompressible data where the margin is wide.
  return pieces * (3 + 7 + 32) + length * 8;
}

// ---------------------------------------------------------------------------
// Optimal parse.

interface ParseResult {
  /** Payload bits (tokens + end of block), excluding any block header. */
  cost: number;
  choiceLen: Uint16Array; // 1 = literal, >= 3 = match length
  choiceDist: Uint16Array;
  litFreq: Uint32Array; // 286 literal/length symbol counts (incl. 256)
  distFreq: Uint32Array; // 30 distance symbol counts
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_LEN = 258;
const MIN_LEN = 3;
const WINDOW = 32768;

// Length ranges that share one length code, beyond the single lengths
// 3..10: within a range the code cost is constant, so the DP prices the
// range's two ends and lets the suffix costs decide.
const LEN_RANGES: Array<[number, number]> = [
  [11, 18],
  [19, 34],
  [35, 66],
  [67, 130],
  [131, 257],
];

function hash3(data: Uint8Array, i: number): number {
  const v = data[i] | (data[i + 1] << 8) | (data[i + 2] << 16);
  return (Math.imul(v, 2654435761) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
}

/** Hash chains over a block: prev[i] is the previous position whose first
 * three bytes hash the same as position i's, or -1. */
function buildChains(data: Uint8Array): Int32Array {
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(data.length).fill(-1);
  for (let i = 0; i + MIN_LEN <= data.length; i++) {
    const h = hash3(data, i);
    prev[i] = head[h];
    head[h] = i;
  }
  return prev;
}

/** Longest match at position i over the chain, nearest among the longest. */
function longestMatch(
  data: Uint8Array,
  prev: Int32Array,
  i: number,
  maxChain: number,
): { len: number; dist: number } {
  const n = data.length;
  const maxPossible = Math.min(MAX_LEN, n - i);
  let bestLen = 0;
  let bestDist = 0;
  let j = prev[i];
  let steps = 0;
  while (j >= 0 && i - j <= WINDOW && steps < maxChain) {
    steps++;
    if (
      bestLen === 0 ||
      (data[j + bestLen] === data[i + bestLen] && data[j] === data[i])
    ) {
      let l = 0;
      while (l < maxPossible && data[j + l] === data[i + l]) l++;
      if (l >= MIN_LEN && l > bestLen) {
        bestLen = l;
        bestDist = i - j;
        if (l >= maxPossible) break;
      }
    }
    j = prev[j];
  }
  return { len: bestLen, dist: bestDist };
}

interface GreedyResult {
  choiceLen: Uint16Array;
  choiceDist: Uint16Array;
  litFreq: Uint32Array;
  distFreq: Uint32Array;
  /** Payload bits of this tokenisation under the fixed Huffman table. */
  fixedCost: number;
}

/**
 * A fast forward greedy parse (longest match, one step of lazy evaluation)
 * under the fixed table. It seeds the dynamic Huffman tables and stands in
 * for the fixed block form; the optimal DP then does the real work.
 */
function greedyParse(data: Uint8Array, maxChain: number): GreedyResult {
  const n = data.length;
  const prev = buildChains(data);
  const choiceLen = new Uint16Array(n);
  const choiceDist = new Uint16Array(n);
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let fixedCost = 0;
  let i = 0;
  while (i < n) {
    let m = { len: 0, dist: 0 };
    if (i + MIN_LEN <= n) m = longestMatch(data, prev, i, maxChain);
    if (m.len >= MIN_LEN && i + 1 < n && i + 1 + MIN_LEN <= n) {
      // Lazy: a longer match starting one byte later wins a literal first.
      const next = longestMatch(data, prev, i + 1, maxChain);
      if (next.len > m.len) m = { len: 0, dist: 0 };
    }
    if (m.len >= MIN_LEN) {
      choiceLen[i] = m.len;
      choiceDist[i] = m.dist;
      const li = lenCodeIndex(m.len);
      litFreq[257 + li]++;
      distFreq[distCodeIndex(m.dist)]++;
      fixedCost +=
        FIXED_LIT[257 + li] + LEN_EXTRA[li] + 5 + DIST_EXTRA[distCodeIndex(m.dist)];
      i += m.len;
    } else {
      choiceLen[i] = 1;
      litFreq[data[i]]++;
      fixedCost += FIXED_LIT[data[i]];
      i++;
    }
  }
  litFreq[256] = 1;
  fixedCost += FIXED_LIT[256];
  return { choiceLen, choiceDist, litFreq, distFreq, fixedCost };
}

function parseBlock(
  data: Uint8Array,
  litLen: Uint8Array,
  distLen: Uint8Array,
  maxChain: number,
): ParseResult {
  const n = data.length;
  const prev = buildChains(data);

  // Per-length and per-distance bit costs under this block's tables. A
  // symbol the table does not carry costs Infinity, which keeps the DP
  // from ever choosing a token the emitter could not write.
  const lenCost = new Float64Array(MAX_LEN + 1).fill(Infinity);
  for (let len = MIN_LEN; len <= MAX_LEN; len++) {
    const li = lenCodeIndex(len);
    const tableLen = litLen[257 + li];
    if (tableLen > 0) lenCost[len] = tableLen + LEN_EXTRA[li];
  }
  const distCost = new Float64Array(WINDOW + 1).fill(Infinity);
  for (let di = 0; di < DIST_BASE.length; di++) {
    const tableLen = distLen[di];
    if (tableLen === 0) continue;
    const lo = DIST_BASE[di];
    const hi = di + 1 < DIST_BASE.length ? DIST_BASE[di + 1] - 1 : WINDOW;
    for (let d = lo; d <= hi; d++) distCost[d] = tableLen + DIST_EXTRA[di];
  }

  const cost = new Float64Array(n + 1);
  const choiceLen = new Uint16Array(n);
  const choiceDist = new Uint16Array(n);
  cost[n] = 0;

  // Scratch for the chain walk's match options at one position.
  const optLen = new Int32Array(maxChain);
  const optDist = new Int32Array(maxChain);
  const optDc = new Float64Array(maxChain);

  for (let i = n - 1; i >= 0; i--) {
    const litTable = litLen[data[i]];
    let best = (litTable > 0 ? litTable : Infinity) + cost[i + 1];
    let bestLen = 1;
    let bestDist = 0;

    if (i + MIN_LEN <= n) {
      let nOpt = 0;
      let longest = 0;
      let j = prev[i];
      let steps = 0;
      const maxPossible = Math.min(MAX_LEN, n - i);
      while (j >= 0 && i - j <= WINDOW && steps < maxChain) {
        steps++;
        // Quick reject: a candidate that cannot beat the longest match
        // already found differs at or before that offset.
        if (
          longest === 0 ||
          (data[j + longest] === data[i + longest] && data[j] === data[i])
        ) {
          let l = 0;
          while (l < maxPossible && data[j + l] === data[i + l]) l++;
          if (l >= MIN_LEN) {
            const dc = distCost[i - j];
            if (dc !== Infinity) {
              optLen[nOpt] = l;
              optDist[nOpt] = i - j;
              optDc[nOpt] = dc;
              nOpt++;
              if (l > longest) longest = l;
              if (l >= maxPossible) break;
            }
          }
        }
        j = prev[j];
      }

      for (let o = 0; o < nOpt; o++) {
        const maxlen = optLen[o];
        const dc = optDc[o];
        // Skip an option dominated by an earlier one at least as long
        // and no dearer in distance cost.
        let dominated = false;
        for (let p = 0; p < o; p++) {
          if (optLen[p] >= maxlen && optDc[p] <= dc) {
            dominated = true;
            break;
          }
        }
        if (dominated) continue;
        const dist = optDist[o];
        const tryLen = (len: number): void => {
          const c = lenCost[len];
          if (c === Infinity) return;
          const total = c + dc + cost[i + len];
          if (total < best) {
            best = total;
            bestLen = len;
            bestDist = dist;
          }
        };
        // Price every short length outright — that is where most text
        // and UI matches live — and the ends of the longer ranges.
        const full = Math.min(maxlen, 18);
        for (let len = MIN_LEN; len <= full; len++) tryLen(len);
        for (const [lo, hi] of LEN_RANGES) {
          if (lo > maxlen) continue;
          const start = Math.max(lo, full + 1);
          if (start <= maxlen) tryLen(start);
          const top = Math.min(hi, maxlen);
          if (top > full && top !== start) tryLen(top);
        }
        if (maxlen > 18) tryLen(maxlen);
      }
    }

    cost[i] = best;
    choiceLen[i] = bestLen;
    choiceDist[i] = bestDist;
  }

  // Symbol frequencies of the winning token walk, for table building.
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let i = 0;
  while (i < n) {
    const len = choiceLen[i];
    if (len === 1) {
      litFreq[data[i]]++;
      i++;
    } else {
      litFreq[257 + lenCodeIndex(len)]++;
      distFreq[distCodeIndex(choiceDist[i])]++;
      i += len;
    }
  }
  litFreq[256] = 1; // end of block

  return { cost: cost[0], choiceLen, choiceDist, litFreq, distFreq };
}

// ---------------------------------------------------------------------------
// The encoder: split into blocks, price each block three ways, emit the
// cheapest form per block.

const BLOCK_SIZE = 262144;

const FIXED_LIT = new Uint8Array(286);
for (let s = 0; s < 286; s++) {
  FIXED_LIT[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
}
const FIXED_DIST = new Uint8Array(30).fill(5);

/**
 * Compress `data` into a raw deflate stream. `maxChain` caps how many
 * hash-chain candidates each position prices; it is the speed/quality
 * knob and a pure function of the caller's choice, never of the clock.
 */
export function deflateOptimal(data: Uint8Array, maxChain = 64): Uint8Array {
  if (data.length === 0) {
    // One final fixed block holding only the end-of-block code.
    return new Uint8Array([0x03, 0x00]);
  }
  const w = new BitWriter(data.length + 1024);
  const blockCount = Math.ceil(data.length / BLOCK_SIZE);
  for (let b = 0; b < blockCount; b++) {
    const start = b * BLOCK_SIZE;
    const slice = data.subarray(start, Math.min(data.length, start + BLOCK_SIZE));
    const final = b === blockCount - 1;

    // Seed the dynamic table from a fast greedy parse (whose tokens also
    // stand in for the fixed-table form), then run the optimal DP under
    // it. The greedy token choices are ones the dynamic costs would not
    // have made, but as a frequency seed they are close; a second DP
    // round under a re-seeded table buys little and costs a full parse.
    const greedy = greedyParse(slice, maxChain);
    const litDyn = limitedLengths(greedy.litFreq, 15);
    const distDyn = limitedLengths(greedy.distFreq, 15);
    const plan = planDynamicHeader(litDyn, distDyn);
    const dynParse = parseBlock(slice, litDyn, distDyn, maxChain);

    const fixedBits = 3 + greedy.fixedCost;
    const dynBits = 3 + plan.headerBits + dynParse.cost;
    const storedBits = storedCostBits(slice.length);

    if (storedBits <= fixedBits && storedBits <= dynBits) {
      emitStored(w, slice, final);
    } else if (dynBits <= fixedBits) {
      w.bits(final ? 1 : 0, 1);
      w.bits(2, 2); // BTYPE = dynamic
      emitDynamicHeader(w, plan);
      emitTokens(w, slice, dynParse.choiceLen, dynParse.choiceDist, litDyn, distDyn);
    } else {
      w.bits(final ? 1 : 0, 1);
      w.bits(1, 2); // BTYPE = fixed
      emitTokens(w, slice, greedy.choiceLen, greedy.choiceDist, FIXED_LIT, FIXED_DIST);
    }
  }
  return w.finish();
}

/** Wrap a raw deflate stream as a zlib stream (header + Adler-32). */
export function zlibWrap(deflateBytes: Uint8Array, raw: Uint8Array): Uint8Array {
  const out = new Uint8Array(deflateBytes.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflateBytes, 2);
  const sum = adler32(raw);
  const t = out.length - 4;
  out[t] = (sum >>> 24) & 0xff;
  out[t + 1] = (sum >>> 16) & 0xff;
  out[t + 2] = (sum >>> 8) & 0xff;
  out[t + 3] = sum & 0xff;
  return out;
}
