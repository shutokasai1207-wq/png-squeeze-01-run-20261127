// analyze.ts — one pass over the pixels that learns everything the colour
// type choice needs: whether the image is grey, whether its alpha is all
// opaque, whether transparency is a single colour (so a tRNS key can carry
// it), and the full colour census while there are few enough colours for a
// palette to be possible.

import type { RgbaImage } from "./pngio.ts";

export interface Analysis {
  /** Distinct RGBA colours, or a number above 256 once a palette is out. */
  colorCount: number;
  allGrey: boolean;
  allOpaque: boolean;
  hasPartialAlpha: boolean;
  /** Grey value usable as a type-0 tRNS key, or -1. */
  greyKey: number;
  /** Packed RGB (r<<16 | g<<8 | b) usable as a type-2 tRNS key, or -1. */
  rgbKey: number;
  /** Distinct colours packed as RGBA u32, in first-seen order (≤256). */
  paletteColors: Uint32Array | null;
  paletteCounts: Uint32Array | null;
}

export function analyse(img: RgbaImage): Analysis {
  const { rgba } = img;
  const pixels = rgba.length / 4;
  const counts = new Map<number, number>();
  let palettePossible = true;
  let allGrey = true;
  let allOpaque = true;
  let hasPartialAlpha = false;
  // The single transparent colour, while transparency stays single.
  let transparentSeen = false;
  let transparentPacked = 0;
  let transparentSingle = true;

  for (let p = 0; p < pixels; p++) {
    const o = p * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const a = rgba[o + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) {
      allOpaque = false;
      if (a !== 0) hasPartialAlpha = true;
      if (a === 0) {
        const packed = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
        if (!transparentSeen) {
          transparentSeen = true;
          transparentPacked = packed;
        } else if (packed !== transparentPacked) {
          transparentSingle = false;
        }
      }
    }
    if (palettePossible) {
      const packed = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const prev = counts.get(packed);
      if (prev === undefined) {
        if (counts.size >= 256) {
          palettePossible = false;
        } else {
          counts.set(packed, 1);
        }
      } else {
        counts.set(packed, prev + 1);
      }
    }
  }

  // A tRNS key must name a colour that no opaque pixel uses, or those
  // pixels would decode as transparent. One extra scan settles it.
  let greyKey = -1;
  let rgbKey = -1;
  if (transparentSeen && transparentSingle && !hasPartialAlpha) {
    const kr = (transparentPacked >>> 24) & 0xff;
    const kg = (transparentPacked >>> 16) & 0xff;
    const kb = (transparentPacked >>> 8) & 0xff;
    let keyOnOpaque = false;
    for (let p = 0; p < pixels; p++) {
      const o = p * 4;
      if (
        rgba[o + 3] === 255 &&
        rgba[o] === kr &&
        rgba[o + 1] === kg &&
        rgba[o + 2] === kb
      ) {
        keyOnOpaque = true;
        break;
      }
    }
    if (!keyOnOpaque) {
      rgbKey = (kr << 16) | (kg << 8) | kb;
      if (allGrey) greyKey = kr;
    }
  }

  let paletteColors: Uint32Array | null = null;
  let paletteCounts: Uint32Array | null = null;
  if (palettePossible) {
    paletteColors = new Uint32Array(counts.size);
    paletteCounts = new Uint32Array(counts.size);
    let i = 0;
    for (const [packed, count] of counts) {
      paletteColors[i] = packed;
      paletteCounts[i] = count;
      i++;
    }
  }

  return {
    colorCount: palettePossible ? counts.size : 257,
    allGrey,
    allOpaque,
    hasPartialAlpha,
    greyKey,
    rgbKey,
    paletteColors,
    paletteCounts,
  };
}

// ---------------------------------------------------------------------------
// Candidate sample layouts. Each candidate is one lossless way to store the
// image: its colour type, packed sample bytes (no filter bytes yet), and
// the PLTE / tRNS payloads where the type needs them. The caller filters
// and compresses each and keeps the smallest finished PNG.

export interface Candidate {
  colorType: number;
  bpp: number;
  samples: Uint8Array;
  palette?: Uint8Array;
  trns?: Uint8Array;
  label: string;
}

function paletteCandidate(
  img: RgbaImage,
  colors: Uint32Array,
  counts: Uint32Array,
  order: number[],
  label: string,
): Candidate {
  const n = colors.length;
  const indexOf = new Map<number, number>();
  const plte = new Uint8Array(n * 3);
  const alphas = new Uint8Array(n);
  for (let slot = 0; slot < n; slot++) {
    const packed = colors[order[slot]];
    indexOf.set(packed, slot);
    plte[slot * 3] = (packed >>> 24) & 0xff;
    plte[slot * 3 + 1] = (packed >>> 16) & 0xff;
    plte[slot * 3 + 2] = (packed >>> 8) & 0xff;
    alphas[slot] = packed & 0xff;
  }
  // tRNS carries the per-index alphas, trailing 255s trimmed; if every
  // alpha is 255 the chunk is omitted entirely.
  let trnsLen = n;
  while (trnsLen > 0 && alphas[trnsLen - 1] === 255) trnsLen--;
  const { rgba } = img;
  const pixels = rgba.length / 4;
  const samples = new Uint8Array(pixels);
  for (let p = 0; p < pixels; p++) {
    const o = p * 4;
    const packed =
      ((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>>
      0;
    samples[p] = indexOf.get(packed)!;
  }
  return {
    colorType: 3,
    bpp: 1,
    samples,
    palette: plte,
    trns: trnsLen > 0 ? alphas.subarray(0, trnsLen) : undefined,
    label,
  };
}

export function buildCandidates(img: RgbaImage, a: Analysis): Candidate[] {
  const { width, height, rgba } = img;
  const pixels = width * height;
  const out: Candidate[] = [];

  if (a.paletteColors !== null && a.paletteCounts !== null) {
    const colors = a.paletteColors;
    const counts = a.paletteCounts;
    const byCount = colors.map((_, i) => i);
    byCount.sort(
      (x, y) => counts[y] - counts[x] || colors[x] - colors[y],
    );
    out.push(paletteCandidate(img, colors, counts, byCount, "palette-count"));
    const byLuminance = colors.map((_, i) => i);
    const lum = (packed: number): number => {
      const r = (packed >>> 24) & 0xff;
      const g = (packed >>> 16) & 0xff;
      const b = (packed >>> 8) & 0xff;
      return 299 * r + 587 * g + 114 * b;
    };
    byLuminance.sort(
      (x, y) =>
        lum(colors[x]) - lum(colors[y]) ||
        counts[y] - counts[x] ||
        colors[x] - colors[y],
    );
    out.push(
      paletteCandidate(img, colors, counts, byLuminance, "palette-luminance"),
    );
  }

  if (a.allGrey) {
    if (a.allOpaque || a.greyKey >= 0) {
      const samples = new Uint8Array(pixels);
      for (let p = 0; p < pixels; p++) samples[p] = rgba[p * 4];
      let trns: Uint8Array | undefined;
      if (a.greyKey >= 0) {
        trns = new Uint8Array(2);
        trns[0] = (a.greyKey >> 8) & 0xff;
        trns[1] = a.greyKey & 0xff;
      }
      out.push({
        colorType: 0,
        bpp: 1,
        samples,
        trns,
        label: a.greyKey >= 0 ? "grey-trns" : "grey",
      });
    } else {
      const samples = new Uint8Array(pixels * 2);
      for (let p = 0; p < pixels; p++) {
        samples[p * 2] = rgba[p * 4];
        samples[p * 2 + 1] = rgba[p * 4 + 3];
      }
      out.push({ colorType: 4, bpp: 2, samples, label: "grey-alpha" });
    }
  } else if (a.allOpaque || a.rgbKey >= 0) {
    const samples = new Uint8Array(pixels * 3);
    for (let p = 0; p < pixels; p++) {
      samples[p * 3] = rgba[p * 4];
      samples[p * 3 + 1] = rgba[p * 4 + 1];
      samples[p * 3 + 2] = rgba[p * 4 + 2];
    }
    let trns: Uint8Array | undefined;
    if (a.rgbKey >= 0) {
      const kr = (a.rgbKey >> 16) & 0xff;
      const kg = (a.rgbKey >> 8) & 0xff;
      const kb = a.rgbKey & 0xff;
      trns = new Uint8Array([0, kr, 0, kg, 0, kb]);
    }
    out.push({
      colorType: 2,
      bpp: 3,
      samples,
      trns,
      label: a.rgbKey >= 0 ? "rgb-trns" : "rgb",
    });
  } else {
    out.push({
      colorType: 6,
      bpp: 4,
      samples: new Uint8Array(rgba),
      label: "rgba",
    });
  }
  return out;
}
