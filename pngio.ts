// pngio.ts — minimal PNG reader/writer for 8-bit, non-interlaced images.
//
// The writer emits exactly the chunk set the checker accepts: IHDR, PLTE
// (palette images only), tRNS (when the caller supplies one), a single IDAT
// holding one zlib stream, and IEND, each with a correct CRC. The reader is
// only as general as the inputs this program is handed: a stored RGBA PNG,
// though it also understands the other 8-bit colour types so nothing about
// the decode depends on how the input happened to be packed.

import { inflateSync } from "node:zlib";

/** A decoded image: straight RGBA samples, one byte per channel. */
export interface RgbaImage {
  width: number;
  height: number;
  /** Row-major RGBA bytes, width * height * 4 long. */
  rgba: Uint8Array;
}

// ---------------------------------------------------------------------------
// CRC-32 (PNG polynomial 0xEDB88320), table driven.

const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c;
}

/** CRC over one or more byte ranges, as stored after each chunk's data. */
export function crc32(...parts: Uint8Array[]): number {
  let c = -1;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      c = CRC_TABLE[(c ^ part[i]) & 0xff] ^ (c >>> 8);
    }
  }
  return (c ^ -1) >>> 0;
}

/** Adler-32 of a byte range, the trailer of every zlib stream. */
export function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  // 5552 is the largest run for which the sums cannot overflow 32 bits.
  for (let i = 0; i < data.length; ) {
    const end = Math.min(i + 5552, data.length);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// Writing.

const PNG_SIGNATURE = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc);
  return out;
}

/** What the encoder needs beyond the zlib stream of the filtered samples. */
export interface EncodeOptions {
  colorType: number;
  /** RGB triples for colour type 3, 3 bytes per palette entry. */
  palette?: Uint8Array;
  /**
   * tRNS payload, already in file form: per-index alpha bytes for colour
   * type 3, one big-endian 16-bit grey for type 0, three for type 2.
   */
  trns?: Uint8Array;
}

/** Assemble a complete PNG around an already-compressed zlib stream. */
export function encodePng(
  width: number,
  height: number,
  zlibStream: Uint8Array,
  opts: EncodeOptions,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = opts.colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const parts: Uint8Array[] = [PNG_SIGNATURE, chunk("IHDR", ihdr)];
  if (opts.palette !== undefined) parts.push(chunk("PLTE", opts.palette));
  if (opts.trns !== undefined) parts.push(chunk("tRNS", opts.trns));
  parts.push(chunk("IDAT", zlibStream));
  parts.push(chunk("IEND", new Uint8Array(0)));

  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading.

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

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
 * Decode a PNG to straight RGBA bytes. Supports bit depth 8, no interlace,
 * colour types 0, 2, 3, 4 and 6 — everything the checker accepts, so the
 * decoder can also verify this program's own output byte for byte.
 */
export function decodePng(bytes: Uint8Array): RgbaImage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colorType = 6;
  let palette: Uint8Array | undefined;
  let trns: Uint8Array | undefined;
  const idat: Uint8Array[] = [];
  let idatLength = 0;

  let at = 8; // signature
  while (at + 8 <= bytes.length) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(
      bytes[at + 4],
      bytes[at + 5],
      bytes[at + 6],
      bytes[at + 7],
    );
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      const bitDepth = bytes[at + 16];
      colorType = bytes[at + 17];
      if (bitDepth !== 8) throw new Error("unsupported bit depth " + bitDepth);
      if (bytes[at + 20] !== 0) throw new Error("interlaced input unsupported");
    } else if (type === "PLTE") {
      palette = new Uint8Array(data);
    } else if (type === "tRNS") {
      trns = new Uint8Array(data);
    } else if (type === "IDAT") {
      idat.push(new Uint8Array(data));
      idatLength += data.length;
    } else if (type === "IEND") {
      break;
    }
    at += 12 + length;
  }

  const joined = new Uint8Array(idatLength);
  let off = 0;
  for (const part of idat) {
    joined.set(part, off);
    off += part.length;
  }
  const raw = inflateSync(joined);

  const channels = CHANNELS[colorType];
  const rowBytes = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  const row = new Uint8Array(rowBytes);
  let prev = new Uint8Array(rowBytes);
  let src = 0;

  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    row.set(raw.subarray(src, src + rowBytes));
    src += rowBytes;
    // Unfilter in place; the left neighbour is `channels` bytes back because
    // every channel of a pixel is filtered against the same channel of the
    // pixel to its left (bit depth 8, so bytes per pixel == channels).
    for (let i = 0; i < rowBytes; i++) {
      const left = i >= channels ? row[i - channels] : 0;
      const up = prev[i];
      const upLeft = i >= channels ? prev[i - channels] : 0;
      let v = row[i];
      if (filter === 1) v = (v + left) & 0xff;
      else if (filter === 2) v = (v + up) & 0xff;
      else if (filter === 3) v = (v + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(left, up, upLeft)) & 0xff;
      else if (filter !== 0) throw new Error("bad filter " + filter);
      row[i] = v;
    }

    const base = y * width * 4;
    if (colorType === 6) {
      rgba.set(row, base);
    } else if (colorType === 2) {
      const keyR = trns ? (trns[0] << 8) | trns[1] : -1;
      const keyG = trns ? (trns[2] << 8) | trns[3] : -1;
      const keyB = trns ? (trns[4] << 8) | trns[5] : -1;
      for (let x = 0; x < width; x++) {
        const s = x * 3;
        const d = base + x * 4;
        rgba[d] = row[s];
        rgba[d + 1] = row[s + 1];
        rgba[d + 2] = row[s + 2];
        rgba[d + 3] =
          row[s] === keyR && row[s + 1] === keyG && row[s + 2] === keyB
            ? 0
            : 255;
      }
    } else if (colorType === 0) {
      const key = trns ? (trns[0] << 8) | trns[1] : -1;
      for (let x = 0; x < width; x++) {
        const d = base + x * 4;
        rgba[d] = row[x];
        rgba[d + 1] = row[x];
        rgba[d + 2] = row[x];
        rgba[d + 3] = row[x] === key ? 0 : 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const s = x * 2;
        const d = base + x * 4;
        rgba[d] = row[s];
        rgba[d + 1] = row[s];
        rgba[d + 2] = row[s];
        rgba[d + 3] = row[s + 1];
      }
    } else if (colorType === 3) {
      if (palette === undefined) throw new Error("palette image without PLTE");
      for (let x = 0; x < width; x++) {
        const idx = row[x];
        const d = base + x * 4;
        rgba[d] = palette[idx * 3];
        rgba[d + 1] = palette[idx * 3 + 1];
        rgba[d + 2] = palette[idx * 3 + 2];
        rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev = row.slice(); // this row becomes the next row's "up"
  }
  return { width, height, rgba };
}
