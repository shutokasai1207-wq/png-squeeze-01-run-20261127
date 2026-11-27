# png-squeeze — squeeze screenshots into the smallest PNG

[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/shutokasai1207-wq/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/shutokasai1207-wq/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor for the make.fun bounty
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127).
It reads a set of eight 1280×720 screenshots and writes each one back as
the smallest PNG it can, byte-exact in every channel of every pixel —
including the colour of fully transparent pixels.

## How it works

- **Colour-type reduction** (`analyze.ts`): one census pass picks the
  smallest lossless storage — a palette when the image has at most 256
  colours (count-ordered and luminance-ordered palettes are both tried),
  grey or grey+alpha when every pixel is grey, a tRNS key when the image
  has exactly one transparent colour, RGB or RGBA otherwise.
- **Filtering** (`filter.ts`): each row is filtered with the
  minimum-sum-of-absolute-differences heuristic; a fixed-Paeth variant is
  kept instead when it compresses smaller.
- **DEFLATE** (`deflate.ts`): a from-scratch optimal-parsing encoder —
  hash chains propose matches, a dynamic program prices every token with
  the block's own length-limited Huffman codes, and each block ships in
  its cheapest of dynamic, fixed or stored form. The result is compared
  against Node's zlib at level 9 and the smaller stream wins.
- **PNG I/O** (`pngio.ts`): just the chunks the format needs — IHDR,
  PLTE, tRNS, one IDAT, IEND — with correct CRCs.

The run is deterministic: no wall clock, no randomness, fixed work
budgets. Two runs over the same set produce byte-identical files.

## Running

```
node main.ts
```

Reads `$MAKEFUN_INPUT_DIR/<id>/image.png` (default `/input`) and writes
`$MAKEFUN_OUTPUT_DIR/<id>/image.png` (default `/output`) for `i001` to
`i008`. Node 22, standard library only.

## Layout

- `main.ts` — the entry point and the per-image compression pipeline
- `pngio.ts` — PNG decoding/encoding, CRC-32, Adler-32
- `analyze.ts` — pixel census and colour-type candidates
- `filter.ts` — PNG row filters (fixed and minimum-sum adaptive)
- `deflate.ts` — the optimal-parsing DEFLATE encoder

## Licence

MIT — see `LICENSE`.

<sub>Entered on [make.fun](https://make.fun/?ref=tbtbaqb8&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
