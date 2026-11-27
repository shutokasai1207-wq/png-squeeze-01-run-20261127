// main.ts — squeeze screenshots into the smallest PNG.
//
// Run as node /bot/main.ts on Node 22. For each instance i001..i008 it
// reads $MAKEFUN_INPUT_DIR/<id>/image.png (default /input), re-encodes the
// image losslessly in as few bytes as it can, and writes
// $MAKEFUN_OUTPUT_DIR/<id>/image.png (default /output). One run answers
// the whole set; the run is deterministic (no wall clock, no randomness,
// fixed work budgets), so two runs write the same bytes.
//
// How it squeezes:
//   - the smallest lossless colour type: a palette when the image has at
//     most 256 colours (two palette orderings tried), grey / grey-and-
//     alpha when every pixel is grey, a tRNS key when the image has one
//     transparent colour, RGB / RGBA otherwise;
//   - filter choice: the adaptive minimum-sum form and every fixed
//     filter are priced (a level-6 screen, then level 9 for the winning
//     colour type) and the smallest kept — for a mostly transparent
//     capture the unfiltered form wins, its rows being long runs of a
//     single pixel that prediction would only disturb;
//   - a from-scratch optimal-parsing DEFLATE encoder (hash chains,
//     dynamic-programming match choice, length-limited dynamic Huffman
//     codes per block), compared against Node's zlib level 9, the
//     smaller stream kept.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { decodePng, encodePng } from "./pngio.ts";
import type { RgbaImage } from "./pngio.ts";
import { analyse, buildCandidates } from "./analyze.ts";
import { filterFixed, filterMinSum } from "./filter.ts";
import { deflateOptimal, zlibWrap } from "./deflate.ts";

/** How far the match search walks a hash chain. */
const MAX_CHAIN = 64;

/** Every filtered form of a candidate worth pricing: the adaptive
 * minimum-sum form and each fixed filter. (For a mostly transparent
 * capture the unfiltered form wins outright — its rows are long runs of
 * one pixel — so None is a real contender, not a formality.) */
function filterVariants(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
): Uint8Array[] {
  const variants: Uint8Array[] = [
    filterMinSum(samples, width, height, bpp),
  ];
  for (let f = 0; f < 5; f++) {
    variants.push(filterFixed(samples, width, height, bpp, f));
  }
  return variants;
}

/** Compress one decoded image to the smallest PNG we can make. */
function compressImage(img: RgbaImage): Uint8Array {
  const analysis = analyse(img);
  const candidates = buildCandidates(img, analysis);

  // Screen every candidate and filter variant with zlib level 6 (fast,
  // and its ranking is reliable); the winning candidate's variants are
  // then priced at level 9, and the best of those streams also faces
  // the optimal-parse deflate.
  let winCand = candidates[0];
  let winVariants: Uint8Array[] = [];
  let winEstimate = Infinity;
  for (const cand of candidates) {
    const variants = filterVariants(cand.samples, img.width, img.height, cand.bpp);
    let best = Infinity;
    for (const v of variants) {
      const z = deflateSync(v, { level: 6 });
      if (z.length < best) best = z.length;
    }
    if (best < winEstimate) {
      winEstimate = best;
      winCand = cand;
      winVariants = variants;
    }
  }

  let bestStream: Uint8Array | null = null;
  let bestFiltered: Uint8Array | null = null;
  for (const v of winVariants) {
    const z = deflateSync(v, { level: 9 });
    if (bestStream === null || z.length < bestStream.length) {
      bestStream = z;
      bestFiltered = v;
    }
  }

  const mine = zlibWrap(deflateOptimal(bestFiltered!, MAX_CHAIN), bestFiltered!);
  const stream = mine.length <= bestStream!.length ? mine : bestStream!;
  return encodePng(img.width, img.height, stream, {
    colorType: winCand.colorType,
    palette: winCand.palette,
    trns: winCand.trns,
  });
}

// ---------------------------------------------------------------------------
// The set: i001..i008, one run, one shared time budget. The work per image
// is a fixed function of its bytes (chain depth and block size are
// constants), so the budget is met by construction, not by watching a
// clock — which the rules forbid as a source of variation anyway.

const IDS = ["i001", "i002", "i003", "i004", "i005", "i006", "i007", "i008"];

const inDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

for (const id of IDS) {
  const input = readFileSync(join(inDir, id, "image.png"));
  const img = decodePng(new Uint8Array(input));
  const png = compressImage(img);
  const dir = join(outDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "image.png"), png);
}
