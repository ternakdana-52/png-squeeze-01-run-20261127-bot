// png-squeeze-01-run-20261127 entry for @ternakdana-52.
//
// A pure-Node (built-ins only) lossless PNG squeezer. For every instance in
// /input/<id>/image.png it writes /output/<id>/image.png, pixel-exact, in the
// contest's format (bit depth 8, not interlaced, only IHDR, PLTE, tRNS, IDAT,
// IEND; one zlib stream in IDAT).
//
// Method, per instance:
//   1. Decode the PNG to RGBA (any colour type 0/2/3/4/6 the contest reads).
//   2. Analyse it (opaque? grey? at most 256 colours? one transparent key?)
//      and build the lossless forms the kit's scale compressor screens:
//      palette by count and by luminance, grey / grey+alpha / RGB / RGBA,
//      with a tRNS key when a single fully-transparent value applies.
//   3. Screen each form's filter candidates in one fused pass over the rows:
//      fixed None, fixed Paeth, per-row minimum-sum, and grouped brute force
//      (one filter per group of 8 rows, chosen by the real deflate size of
//      the group after the preceding 32 KiB). Candidates are ranked by a
//      level-6 deflate of the whole filtered image, PLTE/tRNS chunk bytes
//      included; the smallest wins.
//   4. Re-deflate the winner at level 9 (default and filtered strategies)
//      and level 6, keeping the smallest stream.
// If any instance fails to process, its input file is copied verbatim, so
// the instance is still answered in format (the starter's trivial answer).
//
// The PNG codec and the form analysis are adapted from the kit's own MIT
// code (program/scorer/checker/png.mjs and program/generator/subject/scale.mjs,
// make.fun). The filter screening and the grouped brute force are written
// for this entry. Deterministic: a fixed amount of work per instance, no
// clock, no randomness, no environment-dependent branching.

import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------- PNG codec (adapted from the kit's checker png.mjs, MIT, make.fun) ----------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(Uint8Array.from(type, (ch) => ch.charCodeAt(0)), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) return { ok: false, why: 'bad signature' };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) return { ok: false, why: 'bytes after IEND' };
    if (at + 12 > bytes.length) return { ok: false, why: 'chunk cut short' };
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) return { ok: false, why: 'chunk overruns file' };
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return { ok: false, why: type + ' CRC' };
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType) || header.interlace !== 0) return { ok: false, why: 'unsupported IHDR' };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else return { ok: false, why: 'chunk ' + type };
  }
  if (!ended || idat.length === 0) return { ok: false, why: 'no IEND/IDAT' };
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (e) {
    return { ok: false, why: 'inflate: ' + e.message };
  }
  if (raw.length !== expected) return { ok: false, why: 'inflate length' };
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return { ok: false, why: 'filter ' + ft };
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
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
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, colourType, rgba };
}

// ---------- image analysis + lossless forms (adapted from the kit's scale.mjs, MIT) ----------
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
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
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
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
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------- fused filter screen ----------
// One pass over the rows computes all five trial filters per row and
// accumulates: fixed None, fixed Paeth, per-row minimum-sum, and (channel
// forms only) grouped brute force — one filter per group of 8 rows, chosen
// by the real level-4 deflate size of the group after the preceding 32 KiB
// of chosen output. Candidates are ranked by a level-6 deflate of the whole
// filtered image; the smallest wins.
const GROUP = 8;
const CTX = 32768;
function screenForm(form, width, height) {
  const stride = width * form.bpp;
  const size = height * (stride + 1);
  const channel = form.colourType !== 3;
  // candidates: 0 fixed-0, 1 fixed-4, 2 minsum, 3 grouped-brute (channel only)
  const raws = [new Uint8Array(size), new Uint8Array(size), new Uint8Array(size)];
  if (channel) raws.push(new Uint8Array(size));
  const trial = new Uint8Array(stride);
  const gTrial = channel ? Array.from({ length: 5 }, () => new Uint8Array(GROUP * (stride + 1))) : null;
  const samples = form.samples;
  const bpp = form.bpp;
  let gRow = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let bestMin = Infinity;
    let tMin = 0;
    let minRow = null;
    for (let t = 0; t < 5; t++) {
      let s = 0;
      if (t === 0) {
        for (let i = 0; i < stride; i++) {
          const v = cur[i];
          trial[i] = v;
          s += v < 128 ? v : 256 - v;
        }
      } else if (t === 1) {
        for (let i = 0; i < stride; i++) {
          const v = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
          trial[i] = v;
          s += v < 128 ? v : 256 - v;
        }
      } else if (t === 2) {
        for (let i = 0; i < stride; i++) {
          const v = (cur[i] - (prev === null ? 0 : prev[i])) & 0xff;
          trial[i] = v;
          s += v < 128 ? v : 256 - v;
        }
      } else if (t === 3) {
        for (let i = 0; i < stride; i++) {
          const v = (cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1)) & 0xff;
          trial[i] = v;
          s += v < 128 ? v : 256 - v;
        }
      } else {
        for (let i = 0; i < stride; i++) {
          const a = i >= bpp ? cur[i - bpp] : 0;
          const b = prev === null ? 0 : prev[i];
          const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
          const v = (cur[i] - paeth(a, b, c)) & 0xff;
          trial[i] = v;
          s += v < 128 ? v : 256 - v;
        }
      }
      if (t === 0) {
        raws[0][at] = 0;
        raws[0].set(trial, at + 1);
      }
      if (t === 4) {
        raws[1][at] = 4;
        raws[1].set(trial, at + 1);
      }
      if (channel) {
        const go = gRow * (stride + 1);
        gTrial[t][go] = t;
        gTrial[t].set(trial, go + 1);
      }
      if (s < bestMin) {
        bestMin = s;
        tMin = t;
        minRow = trial.slice();
      }
    }
    raws[2][at] = tMin;
    raws[2].set(minRow, at + 1);
    if (channel) {
      gRow++;
      if (gRow === GROUP || y === height - 1) {
        const gAt = (y - gRow + 1) * (stride + 1);
        const gLen = gRow * (stride + 1);
        const before = raws[3].subarray(Math.max(0, gAt - CTX), gAt);
        let best = Infinity;
        let type = 0;
        for (let t = 0; t < 5; t++) {
          const len = deflateSync(gTrial[t].subarray(0, gLen), before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
          if (len < best) {
            best = len;
            type = t;
          }
        }
        raws[3].set(gTrial[type].subarray(0, gLen), gAt);
        gRow = 0;
      }
    }
  }
  let best = null;
  for (let i = 0; i < raws.length; i++) {
    const z = deflateSync(raws[i], { level: 6, memLevel: 8 });
    const bytes = z.length + chunkBytes(form);
    if (best === null || bytes < best.bytes) best = { data: raws[i], zlib6: z, bytes };
  }
  return best;
}
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- driver ----------
// One instance is squeezed on its own so a bad instance can never abort the
// run: any failure falls back to the starter's verbatim copy, which is
// pixel-exact and in format, and a failure of even that is swallowed so the
// remaining instances are still answered.
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
function squeezeOne(id) {
  const inPath = join(I, id, 'image.png');
  const outDir = join(O, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  try {
    const img = decodePng(new Uint8Array(readFileSync(inPath)));
    if (!img.ok) throw new Error(img.why);
    let best = null;
    for (const form of formsOf(img.rgba)) {
      const r = screenForm(form, img.width, img.height);
      if (best === null || r.bytes < best.bytes) best = { ...r, form };
    }
    const d9 = deflateSync(best.data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
    const d9f = deflateSync(best.data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED });
    let zlib = d9.length <= d9f.length ? d9 : d9f;
    if (best.zlib6.length < zlib.length) zlib = best.zlib6;
    writeFileSync(outPath, pngOfForm(img.width, img.height, best.form, new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length)));
  } catch {
    // Never leave an instance unanswered: fall back to the starter's
    // verbatim copy, which is pixel-exact and in format.
    try {
      copyFileSync(inPath, outPath);
    } catch {
      // Nothing more can be done for this instance; the others still run.
    }
  }
}
for (const id of readdirSync(I).sort()) {
  try {
    squeezeOne(id);
  } catch {
    // Isolate a per-instance failure (e.g. an unreadable output directory).
  }
}
