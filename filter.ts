// filter.ts — PNG row filtering of packed sample data.
//
// Samples are the image already reduced to its stored colour type: `bpp`
// bytes per pixel (1 for grey and palette, 2 for grey+alpha, 3 for RGB,
// 4 for RGBA), `width` pixels per row, `height` rows. Every function here
// returns the filtered stream the encoder feeds to deflate: each row
// preceded by its filter-type byte.

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Filter one row into `out` (which has the filter byte already placed at
 * out[0] by the caller when writing a whole image; here out holds just the
 * filtered bytes). `prev` is the previous row's unfiltered samples, or null
 * for the first row.
 */
export function filterRowInto(
  filter: number,
  cur: Uint8Array,
  prev: Uint8Array | null,
  bpp: number,
  out: Uint8Array,
): void {
  const n = cur.length;
  if (filter === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    let predictor = 0;
    if (filter === 1) predictor = left;
    else if (filter === 2) predictor = up;
    else if (filter === 3) predictor = (left + up) >> 1;
    else predictor = paeth(left, up, upLeft);
    out[i] = (cur[i] - predictor) & 0xff;
  }
}

/** Apply one fixed filter type to every row. */
export function filterFixed(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  filter: number,
): Uint8Array {
  const rowBytes = width * bpp;
  const out = new Uint8Array(height * (rowBytes + 1));
  const scratch = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev =
      y === 0 ? null : samples.subarray((y - 1) * rowBytes, y * rowBytes);
    const at = y * (rowBytes + 1);
    out[at] = filter;
    filterRowInto(filter, cur, prev, bpp, scratch);
    out.set(scratch, at + 1);
  }
  return out;
}

/**
 * Adaptive filtering: for each row, try all five filters and keep the one
 * whose filtered bytes have the smallest sum of absolute values read as
 * signed bytes (the minimum-sum-of-absolute-differences heuristic). Signed
 * reading rewards rows that filter to small magnitudes either side of zero,
 * which is what a good predictor leaves behind.
 */
export function filterMinSum(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
): Uint8Array {
  const rowBytes = width * bpp;
  const out = new Uint8Array(height * (rowBytes + 1));
  const candidate = new Uint8Array(rowBytes);
  const best = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev =
      y === 0 ? null : samples.subarray((y - 1) * rowBytes, y * rowBytes);
    let bestFilter = 0;
    let bestScore = Infinity;
    for (let f = 0; f < 5; f++) {
      filterRowInto(f, cur, prev, bpp, candidate);
      let score = 0;
      for (let i = 0; i < rowBytes; i++) {
        const v = candidate[i];
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        bestFilter = f;
        best.set(candidate);
      }
    }
    const at = y * (rowBytes + 1);
    out[at] = bestFilter;
    out.set(best, at + 1);
  }
  return out;
}
