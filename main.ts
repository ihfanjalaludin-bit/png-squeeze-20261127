// png-squeeze: squeeze each 1280x720 RGBA screenshot into the smallest
// lossless PNG the contest's decoder accepts. Pure Node built-ins only.
// One wall budget covers all 8 instances, and the two graded runs must
// produce byte-identical output, so every choice here is a fixed amount
// of work decided by the image bytes alone: no clock, no randomness,
// no environment-dependent behaviour.
//
// Pipeline per instance:
//   1. decode the stored type-6 input PNG to RGBA,
//   2. analyse it (opaque? grey? at most 256 colours? one transparent key?),
//   3. screen every exact form the image admits (palette by count / by
//      luminance, grey, grey+alpha, RGB, RGBA, with a tRNS key where one
//      exists) under every filter choice, weighing each by zlib level 6,
//   4. write the winning form's filtered data with the smallest of three
//      level-9 deflate variants (default, filtered strategy, block-split),
//   5. emit a PNG holding only IHDR, PLTE, tRNS, IDAT, IEND.
import { constants, createDeflateRaw, deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// Checksums and PNG assembly
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrData(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8;
  data[9] = colourType;
  return data;
}

// Assemble a PNG from its chunks: [type, data] pairs, in order.
function assemblePng(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    out.set(chunkBytes(type, data), at);
    at += 12 + data.length;
  }
  return out;
}

// A zlib stream wrapping raw deflate bytes: header for level 9 + adler.
function wrapZlib(rawDeflate, raw) {
  const out = new Uint8Array(2 + rawDeflate.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(rawDeflate, 2);
  new DataView(out.buffer).setUint32(2 + rawDeflate.length, adler32(raw));
  return out;
}

// ---------------------------------------------------------------------------
// PNG decoding (bit depth 8, non-interlaced, colour types 0, 2, 3, 4, 6)
// ---------------------------------------------------------------------------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Undo one row's filter in place: `filtered` holds the row's filtered
// bytes, `prev` the unfiltered row above (or null), `bpp` bytes per pixel.
function unfilterRow(type, filtered, prev, bpp, out) {
  const n = filtered.length;
  if (type === 0) {
    out.set(filtered);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = filtered[i] + (i >= bpp ? out[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = filtered[i] + (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? out[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      out[i] = filtered[i] + ((left + up) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = filtered[i] + paethPredictor(a, b, c);
    }
  }
}

// Decode a PNG file's bytes to { width, height, rgba }.
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let ended = false;
  while (at < bytes.length && !ended) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      header = {
        width: new DataView(data.buffer, data.byteOffset, 13).getUint32(0),
        height: new DataView(data.buffer, data.byteOffset, 13).getUint32(4),
        colourType: data[9],
      };
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      ended = true;
    }
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filterType = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    unfilterRow(filterType, src, prev, bpp, out);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// PNG filtering
// ---------------------------------------------------------------------------

// Filter one row: `cur` the row's samples, `prev` the row above or null.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((left + up) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredictor(a, b, c);
    }
  }
}

// Minimum-sum cost of a filtered row: bytes read as signed, summed absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Fewest-distinct-pairs cost of a filtered row: how many distinct
// neighbouring byte pairs it holds (seen[] is a stamp array, reused).
function pairsCost(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// Image analysis and exact forms
// ---------------------------------------------------------------------------

// A colour as one 32-bit key built from its bytes (platform-independent).
function colourKey(r, g, b, a) {
  return ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const key = colourKey(rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]);
      const prev = counts.get(key);
      if (prev === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, prev + 1);
      }
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((key) => ({
        r: (key >>> 24) & 0xff,
        g: (key >>> 16) & 0xff,
        b: (key >>> 8) & 0xff,
        a: key & 0xff,
        word: key,
        count: counts.get(key),
      }));
  return { opaque, grey, colours };
}

// The one fully transparent value (grey sample or RGB triple) the image
// may key by tRNS instead of carrying an alpha channel: every pixel is
// opaque or exactly that value at alpha 0, and no opaque pixel shares it.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in a channel colour type (0, 2, 4 or 6).
function samplesOf(rgba, colourType) {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const channels = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * channels);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += channels) {
    if (colourType === 0) {
      out[s] = rgba[d];
    } else if (colourType === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function luminance(c) {
  return 299 * c.r + 587 * c.g + 114 * c.b;
}

// A palette form: entries ordered transparent-first, then by `order`
// ('count' or 'luminance'); tRNS covers entries up to the last
// non-opaque one, so transparent entries first keeps it short.
function paletteForm(rgba, colours, order) {
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(colourKey(rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3]));
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// Every exact form an image admits, each with its filter choices.
// A palette image that is not grey is held by its palette alone; a grey
// image is tried as palette and as grey/grey+alpha; anything else as
// RGB/RGBA, with a tRNS key where one exists.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), filters: [0] });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), filters: [0, 'minsum', 'brute'] });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let colourType;
  let trns = null;
  if (grey) {
    colourType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  forms.push({
    colourType,
    bpp,
    samples: samplesOf(rgba, colourType),
    plte: null,
    trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// The bytes a form's PLTE and tRNS chunks add to its file.
function chunkOverhead(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------------------------------------------------------------------------
// Filtering a whole image by one choice
// ---------------------------------------------------------------------------

const SCREEN = { level: 6, memLevel: 8 };

// Brute force weighs each row's five filters by compressing the row after
// the 32 KiB written before it (as its dictionary), at level 4.
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// Filter `samples` (height rows of width x bpp) by `choice`: a fixed
// filter type 0-4, or 'minsum', 'pairs' or 'brute' per row. Writes into
// `raw` when given (reused across choices of the same size).
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsCost(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Screening and final encoding
// ---------------------------------------------------------------------------

// Screen every form/filter choice at level 6; the winner is the smallest
// zlib stream plus its PLTE/tRNS chunk bytes. First on a tie.
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const overhead = chunkOverhead(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else {
        spare = data;
      }
    }
  }
  return best;
}

// Block-split deflate: the filtered data in row-aligned blocks, each its
// own raw deflate stream (fresh Huffman trees per block), all but the
// last flushed with Z_SYNC_FLUSH so the streams concatenate into one.
// Wrapped as a single zlib stream. Deterministic: fixed block size and
// fixed flush points. (One-shot deflateSync ignores its flush option,
// so this uses the streaming API, awaited in order.)
const BLOCK_ROWS = 128;

function blockSplitDeflate(data, width, bpp) {
  return new Promise((resolve, reject) => {
    const def = createDeflateRaw({ level: 9, memLevel: 9 });
    const parts = [];
    def.on('data', (chunk) => parts.push(chunk));
    def.on('error', reject);
    def.on('end', () => resolve(wrapZlib(Buffer.concat(parts), data)));
    const rowBytes = width * bpp + 1;
    const rows = data.length / rowBytes;
    let at = 0;
    const next = () => {
      if (at >= rows) {
        def.end();
        return;
      }
      const end = Math.min(rows, at + BLOCK_ROWS);
      const chunk = data.subarray(at * rowBytes, end * rowBytes);
      const last = end === rows;
      at = end;
      if (last) def.end(chunk);
      else def.write(chunk, () => def.flush(constants.Z_SYNC_FLUSH, next));
    };
    next();
  });
}

// Encode the winning form's filtered data: try level 9 default, level 9
// with the filtered strategy, and block-split level 9; keep the smallest
// complete PNG. All three are pure functions of the bytes.
async function encodeBest(winner, width, height) {
  const { form, data } = winner;
  const chunksFor = (idat) => {
    const chunks = [['IHDR', ihdrData(width, height, form.colourType)]];
    if (form.plte !== null) chunks.push(['PLTE', form.plte]);
    if (form.trns !== null) chunks.push(['tRNS', form.trns]);
    chunks.push(['IDAT', idat]);
    chunks.push(['IEND', new Uint8Array(0)]);
    return chunks;
  };
  const candidates = [
    deflateSync(data, { level: 9, memLevel: 9 }),
    deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }),
    await blockSplitDeflate(data, width, form.bpp),
  ];
  let best = null;
  for (const idat of candidates) {
    const png = assemblePng(chunksFor(idat));
    if (best === null || png.length < best.length) best = png;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Main: one PNG per instance directory, same bytes every run
// ---------------------------------------------------------------------------

async function main() {
  for (const id of readdirSync(INPUT_DIR).sort()) {
    const bytes = readFileSync(join(INPUT_DIR, id, 'image.png'));
    const { width, height, rgba } = decodePng(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    const winner = screen(rgba, width, height);
    const png = await encodeBest(winner, width, height);
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
