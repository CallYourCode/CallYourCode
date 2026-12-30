/* WHAT A HEIC WILL MAKE THE DECODER DO, read from the file before it does it.
 *
 * libheif sizes a picture by what the container SAYS (the `ispe` property,
 * then any crop), and its own size limit (heif_context_set_maximum_image_size_
 * limit) checks that claim. The HEVC decoder underneath decodes whatever the
 * coded stream says, at its own size. A file whose `ispe` says 100 x 80 over an
 * 80 MP stream passed every check and was decoded in full: 18 KB of file, 660
 * MB of engine memory, then a crash (photo-heic verification, 2026-12-30;
 * proven again with the limit set: scratchpad/photo-batch/final/heic-r2-1-repro).
 *
 * So the bound is taken from the streams themselves. For the primary image
 * (and the alpha plane libheif decodes with it) this walks the item graph the
 * decoder will walk, reads each HEVC item's sequence parameter set from its
 * `hvcC` (the picture size the decoder will allocate), and adds up:
 *   - coded pixels: every picture the decoder will decode, at its coded size.
 *     A grid decodes every tile; an iPhone 48 MP photo is 192 tiles of 512 x
 *     512, 50.3 MP coded for 48.8 MP shown, because the last row and column
 *     overhang the picture. One sixteenth over the shown-size cap covers that
 *     overhang and nothing like a second picture.
 *   - shown pixels: the grid's output size, or the single picture's size after
 *     its conformance window, which must fit the cap like before.
 * A grid must also be laid out the way the HEIF spec lays one out (rows x
 * columns tiles, all one size, covering the output with less than a tile to
 * spare), or the photo is not read.
 *
 * Bounded itself: only the `ftyp` (first 64 brands) and the `meta` box (at
 * most 4 MiB) are parsed, with caps on items, references and associations
 * (libheif's own 1000 items), and nothing is allocated per byte of the file.
 * A file this cannot account for is refused, never guessed at.
 *
 *   bun test agent-engine/src/chat/heif-budget.test.ts
 */

export type HeifBudget =
  | { ok: true; codedPixels: number; shownPixels: number; pictures: number }
  | { ok: false; reason: "not-heif" | "unreadable" | "unsupported" | "too-big"; codedPixels?: number;
      detail: string };

const HEIF_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs", "mif1", "msf1"]);
const MAX_BRANDS = 64;
const MAX_META_BYTES = 4 * 1024 * 1024;
const MAX_ITEMS = 1000;
const MAX_BOXES = 4096;
const MAX_REFS = 8192;
const MAX_SPS_BYTES = 4096;
const ALPHA_URNS = new Set(["urn:mpeg:hevc:2015:auxid:1", "urn:mpeg:mpegB:cicp:systems:auxiliary:alpha"]);

/** The coded-pixel allowance over the shown-size cap: tiles overhang the picture. */
export function codedPixelBudget(maxPixels: number): number {
  return maxPixels + Math.floor(maxPixels / 16);
}

class Unreadable extends Error {}
class Unsupported extends Error {}
const bad = (why: string): never => { throw new Unreadable(why); };

type Box = { type: string; start: number; body: number; end: number };

function u16(b: Uint8Array, at: number): number { return (b[at] << 8) | b[at + 1]; }
function u32(b: Uint8Array, at: number): number { return ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0; }
function fourcc(b: Uint8Array, at: number): string {
  return String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
}
function uN(b: Uint8Array, at: number, n: number, end: number): number {
  if (at + n > end) bad("a field runs past its box");
  if (n === 0) return 0;
  if (n === 2) return u16(b, at);
  if (n === 4) return u32(b, at);
  if (n === 8) {
    const hi = u32(b, at);
    if (hi > 0x1fffff) bad("a 64-bit field is out of range");
    return hi * 2 ** 32 + u32(b, at + 4);
  }
  return bad("a field of an unknown width");
}

/** The child boxes of [start, end), each checked to lie inside it. */
function children(b: Uint8Array, start: number, end: number): Box[] {
  const out: Box[] = [];
  let at = start;
  while (at < end) {
    if (end - at < 8) bad("a box header runs past its parent");
    let size = u32(b, at);
    let body = at + 8;
    if (size === 1) { size = uN(b, at + 8, 8, end); body = at + 16; }
    else if (size === 0) size = end - at;
    if (size < body - at || at + size > end) bad("a box runs past its parent");
    out.push({ type: fourcc(b, at + 4), start: at, body, end: at + size });
    if (out.length > MAX_BOXES) bad("too many boxes");
    at += size;
  }
  return out;
}
const one = (boxes: Box[], type: string): Box | undefined => boxes.find((x) => x.type === type);

/** HEVC: the coded size from an hvcC's sequence parameter set, and the size
 *  after its conformance window (what the decoder hands on). */
function spsSize(b: Uint8Array, hv: Box): { codedW: number; codedH: number; w: number; h: number } {
  let at = hv.body;
  if (hv.end - at < 23) bad("the HEVC configuration is short");
  const arrays = b[at + 22];
  at += 23;
  for (let i = 0; i < arrays; i++) {
    if (at + 3 > hv.end) bad("the HEVC configuration is short");
    const nalType = b[at] & 0x3f;
    const count = u16(b, at + 1);
    at += 3;
    for (let k = 0; k < count; k++) {
      if (at + 2 > hv.end) bad("the HEVC configuration is short");
      const len = u16(b, at);
      at += 2;
      if (at + len > hv.end) bad("a parameter set runs past its box");
      if (nalType === 33) return parseSps(b, at, len);
      at += len;
    }
  }
  throw new Unreadable("the HEVC configuration has no sequence parameter set");
}

function parseSps(src: Uint8Array, at: number, len: number) {
  if (len < 4 || len > MAX_SPS_BYTES) bad("the sequence parameter set has an impossible length");
  // NAL header (2 bytes) off, emulation prevention bytes (00 00 03) out
  const rbsp = new Uint8Array(len);
  let n = 0;
  let zeros = 0;
  for (let i = at + 2; i < at + len; i++) {
    const v = src[i];
    if (zeros >= 2 && v === 3) { zeros = 0; continue; }
    rbsp[n++] = v;
    zeros = v === 0 ? zeros + 1 : 0;
  }
  let bit = 0;
  const total = n * 8;
  const u = (k: number): number => {
    let v = 0;
    for (let i = 0; i < k; i++) {
      if (bit >= total) bad("the sequence parameter set is short");
      v = v * 2 + ((rbsp[bit >> 3] >> (7 - (bit & 7))) & 1);
      bit++;
    }
    return v;
  };
  const ue = (): number => {
    let lz = 0;
    while (u(1) === 0) if (++lz > 31) bad("the sequence parameter set has a malformed number");
    return 2 ** lz - 1 + u(lz);
  };
  u(4); // sps_video_parameter_set_id
  const subLayers = u(3); // sps_max_sub_layers_minus1
  u(1); // sps_temporal_id_nesting_flag
  // profile_tier_level(1, subLayers)
  u(8); u(32); u(4); u(32); u(12); // profile space/tier/idc, compat flags, 4 flags, 43 + 1 bits
  u(8); // general_level_idc
  const prof: number[] = [];
  const lev: number[] = [];
  for (let i = 0; i < subLayers; i++) { prof.push(u(1)); lev.push(u(1)); }
  if (subLayers > 0) for (let i = subLayers; i < 8; i++) u(2);
  for (let i = 0; i < subLayers; i++) {
    if (prof[i]) { u(8); u(32); u(32); u(16); }
    if (lev[i]) u(8);
  }
  ue(); // sps_seq_parameter_set_id
  const chroma = ue();
  if (chroma > 3) bad("the sequence parameter set has an impossible chroma format");
  let separate = 0;
  if (chroma === 3) separate = u(1);
  const codedW = ue();
  const codedH = ue();
  let left = 0, right = 0, top = 0, bottom = 0;
  if (u(1)) { left = ue(); right = ue(); top = ue(); bottom = ue(); }
  const subW = chroma === 1 || chroma === 2 ? (separate ? 1 : 2) : 1;
  const subH = chroma === 1 && !separate ? 2 : 1;
  const w = codedW - subW * (left + right);
  const h = codedH - subH * (top + bottom);
  if (!(codedW > 0 && codedH > 0 && w > 0 && h > 0) || codedW > 65535 || codedH > 65535) {
    bad("the sequence parameter set has an impossible picture size");
  }
  return { codedW, codedH, w, h };
}

type Item = { id: number; type: string };
type Loc = { method: number; extents: { off: number; len: number }[] };

/** Read the `meta` box into what the walk needs. */
function readMeta(b: Uint8Array, meta: Box) {
  const kids = children(b, meta.body + 4, meta.end);
  const hdlr = one(kids, "hdlr");
  if (!hdlr || hdlr.end - hdlr.body < 12 || fourcc(b, hdlr.body + 8) !== "pict") {
    throw new Unsupported("not a picture container");
  }
  const pitm = one(kids, "pitm") ?? bad("no primary item");
  if (pitm.end - pitm.body < 6) bad("the primary item box is short");
  const primary = b[pitm.body] === 0 ? uN(b, pitm.body + 4, 2, pitm.end) : uN(b, pitm.body + 4, 4, pitm.end);

  const items = new Map<number, Item>();
  const iinf = one(kids, "iinf") ?? bad("no item list");
  const iinfFirst = iinf.body + 4 + (b[iinf.body] === 0 ? 2 : 4);
  for (const infe of children(b, iinfFirst, iinf.end)) {
    if (infe.type !== "infe") continue;
    const ver = b[infe.body];
    if (ver < 2) continue; // no item type (an old style item); never a picture the walk needs
    const id = ver === 2 ? uN(b, infe.body + 4, 2, infe.end) : uN(b, infe.body + 4, 4, infe.end);
    const typeAt = infe.body + 4 + (ver === 2 ? 2 : 4) + 2;
    if (typeAt + 4 > infe.end) bad("an item entry is short");
    items.set(id, { id, type: fourcc(b, typeAt) });
    if (items.size > MAX_ITEMS) bad("too many items");
  }

  const refs = new Map<string, Map<number, number[]>>(); // type -> from -> to[]
  let refCount = 0;
  const iref = one(kids, "iref");
  if (iref) {
    const wide = b[iref.body] !== 0;
    const idw = wide ? 4 : 2;
    for (const r of children(b, iref.body + 4, iref.end)) {
      const from = uN(b, r.body, idw, r.end);
      const count = uN(b, r.body + idw, 2, r.end);
      refCount += count;
      if (refCount > MAX_REFS) bad("too many item references");
      const to: number[] = [];
      for (let i = 0; i < count; i++) to.push(uN(b, r.body + idw + 2 + i * idw, idw, r.end));
      let byFrom = refs.get(r.type);
      if (!byFrom) refs.set(r.type, (byFrom = new Map()));
      byFrom.set(from, [...(byFrom.get(from) ?? []), ...to]);
    }
  }

  const props: Box[] = [];
  const assoc = new Map<number, number[]>(); // item -> property indices (1-based)
  const iprp = one(kids, "iprp");
  if (iprp) {
    const p = children(b, iprp.body, iprp.end);
    const ipco = one(p, "ipco");
    if (ipco) props.push(...children(b, ipco.body, ipco.end));
    for (const ipma of p.filter((x) => x.type === "ipma")) {
      if (ipma.end - ipma.body < 8) bad("the property associations are short");
      const ver = b[ipma.body];
      const wideIdx = (b[ipma.body + 3] & 1) === 1;
      const n = uN(b, ipma.body + 4, 4, ipma.end);
      if (n > MAX_ITEMS) bad("too many property associations");
      let at = ipma.body + 8;
      for (let i = 0; i < n; i++) {
        const id = uN(b, at, ver < 1 ? 2 : 4, ipma.end);
        at += ver < 1 ? 2 : 4;
        if (at + 1 > ipma.end) bad("a property association runs past its box");
        const count = b[at]; // association_count
        at += 1;
        const list: number[] = [];
        for (let k = 0; k < count; k++) {
          if (at + (wideIdx ? 2 : 1) > ipma.end) bad("a property association runs past its box");
          list.push(wideIdx ? u16(b, at) & 0x7fff : b[at] & 0x7f);
          at += wideIdx ? 2 : 1;
        }
        assoc.set(id, [...(assoc.get(id) ?? []), ...list]);
      }
    }
  }

  const locs = new Map<number, Loc>();
  const iloc = one(kids, "iloc");
  if (iloc) {
    const ver = b[iloc.body];
    if (ver > 2) throw new Unsupported("an unknown item location layout");
    let at = iloc.body + 4;
    if (at + 2 > iloc.end) bad("the item locations are short");
    const offSize = b[at] >> 4, lenSize = b[at] & 15, baseSize = b[at + 1] >> 4;
    const idxSize = ver >= 1 ? b[at + 1] & 15 : 0;
    at += 2;
    const count = uN(b, at, ver < 2 ? 2 : 4, iloc.end);
    at += ver < 2 ? 2 : 4;
    if (count > MAX_ITEMS) bad("too many item locations");
    for (let i = 0; i < count; i++) {
      const id = uN(b, at, ver < 2 ? 2 : 4, iloc.end);
      at += ver < 2 ? 2 : 4;
      let method = 0;
      if (ver >= 1) { method = uN(b, at, 2, iloc.end) & 15; at += 2; }
      at += 2; // data_reference_index
      const base = uN(b, at, baseSize, iloc.end);
      at += baseSize;
      const n = uN(b, at, 2, iloc.end);
      at += 2;
      const extents: { off: number; len: number }[] = [];
      for (let k = 0; k < n; k++) {
        at += idxSize;
        const off = uN(b, at, offSize, iloc.end);
        at += offSize;
        const len = uN(b, at, lenSize, iloc.end);
        at += lenSize;
        extents.push({ off: base + off, len });
      }
      locs.set(id, { method, extents });
    }
  }
  const idat = one(kids, "idat");
  return { primary, items, refs, props, assoc, locs, idat };
}

/** Account for every picture the decoder decodes to show the primary image. */
export function heifDecodeBudget(b: Uint8Array, maxPixels: number): HeifBudget {
  try {
    // the brands first, from the first box alone: a file that is not HEIF at all
    // is told so, whatever the rest of it looks like
    const ftypSize = b.length >= 16 ? u32(b, 0) : 0;
    if (b.length < 16 || fourcc(b, 4) !== "ftyp" || ftypSize < 16 || ftypSize > b.length) {
      return { ok: false, reason: "not-heif", detail: "no ftyp box first" };
    }
    const top = children(b, 0, b.length);
    const ftyp = top[0];
    const brands = [fourcc(b, ftyp.body)];
    for (let at = ftyp.body + 8; at + 4 <= ftyp.end && brands.length <= MAX_BRANDS; at += 4) brands.push(fourcc(b, at));
    if (!brands.some((x) => HEIF_BRANDS.has(x))) return { ok: false, reason: "not-heif", detail: "no HEIF brand" };
    const meta = one(top, "meta");
    if (!meta) return { ok: false, reason: "unreadable", detail: "no meta box" };
    if (meta.end - meta.start > MAX_META_BYTES) return { ok: false, reason: "unsupported", detail: "meta box over 4 MiB" };
    const m = readMeta(b, meta);

    const propOf = (id: number, type: string): Box | undefined => {
      for (const idx of m.assoc.get(id) ?? []) {
        const p = m.props[idx - 1];
        if (p && p.type === type) return p;
      }
      return undefined;
    };
    const dataOf = (id: number): Uint8Array => {
      const loc = m.locs.get(id) ?? bad("an item has no location");
      const parts: Uint8Array[] = [];
      let total = 0;
      for (const e of loc.extents) {
        let from: number;
        let limit: number;
        if (loc.method === 0) { from = e.off; limit = b.length; }
        else if (loc.method === 1 && m.idat) { from = m.idat.body + e.off; limit = m.idat.end; }
        else throw new Unsupported("an item stored in a way the walk does not read");
        if (e.len > 64 || from + e.len > limit) bad("an item's data lies outside the file");
        parts.push(b.subarray(from, from + e.len));
        total += e.len;
      }
      const out = new Uint8Array(total);
      let at = 0;
      for (const p of parts) { out.set(p, at); at += p.length; }
      return out;
    };
    const inFile = (id: number) => {
      const loc = m.locs.get(id) ?? bad("an item has no location");
      for (const e of loc.extents) {
        if (loc.method === 0 && e.off + e.len > b.length) bad("an item's data lies outside the file");
      }
    };

    let coded = 0;
    let pictures = 0;
    const hevc = (id: number) => {
      const hv = propOf(id, "hvcC") ?? bad("an HEVC item has no configuration");
      inFile(id);
      const s = spsSize(b, hv);
      coded += s.codedW * s.codedH;
      pictures++;
      return s;
    };
    /* The shown size of an item, adding what decoding it costs to `coded`. */
    const walk = (id: number, depth: number): { w: number; h: number } => {
      if (depth > 3) throw new Unsupported("a chain of derived images");
      const item = m.items.get(id) ?? bad("a referenced item is missing");
      if (item.type === "hvc1") {
        const s = hevc(id);
        return { w: s.w, h: s.h };
      }
      if (item.type === "iden") {
        const src = m.refs.get("dimg")?.get(id) ?? [];
        if (src.length !== 1) bad("a derived image without exactly one source");
        return walk(src[0], depth + 1);
      }
      if (item.type === "grid") {
        const d = dataOf(id);
        if (d.length < 8 || d[0] !== 0) bad("a grid description of an unknown form");
        const wide = (d[1] & 1) === 1;
        if (wide && d.length < 12) bad("a grid description is short");
        const rows = d[2] + 1, cols = d[3] + 1;
        const outW = wide ? u32(d, 4) : u16(d, 4);
        const outH = wide ? u32(d, 8) : u16(d, 6);
        const tiles = m.refs.get("dimg")?.get(id) ?? [];
        if (tiles.length !== rows * cols || !outW || !outH) bad("a grid whose tiles do not match its rows and columns");
        let tw = 0, th = 0;
        for (const t of tiles) {
          if (m.items.get(t)?.type !== "hvc1") throw new Unsupported("a grid of tiles that are not HEVC");
          const s = hevc(t);
          if (!tw) { tw = s.w; th = s.h; }
          else if (s.w !== tw || s.h !== th) bad("a grid whose tiles are not all one size");
          if (coded > codedPixelBudget(maxPixels)) return { w: outW, h: outH };
        }
        if (Math.ceil(outW / tw) !== cols || Math.ceil(outH / th) !== rows) bad("a grid whose tiles do not cover its picture");
        return { w: outW, h: outH };
      }
      throw new Unsupported(`a ${item.type.replace(/[^\x20-\x7e]/g, "?")} image`);
    };

    const primary = m.items.get(m.primary) ?? bad("the primary item is missing");
    const shown = walk(primary.id, 0);
    // the alpha plane libheif decodes along with the picture
    for (const [from, to] of m.refs.get("auxl") ?? []) {
      if (!to.includes(primary.id)) continue;
      const auxC = propOf(from, "auxC");
      if (!auxC) continue;
      let urn = "";
      for (let at = auxC.body + 4; at < auxC.end && b[at] !== 0 && urn.length < 128; at++) urn += String.fromCharCode(b[at]);
      if (ALPHA_URNS.has(urn)) walk(from, 0);
    }
    const shownPixels = shown.w * shown.h;
    if (coded > codedPixelBudget(maxPixels) || shownPixels > maxPixels) {
      return { ok: false, reason: "too-big", codedPixels: Math.max(coded, shownPixels),
        detail: `coded ${coded}, shown ${shown.w}x${shown.h}` };
    }
    return { ok: true, codedPixels: coded, shownPixels, pictures };
  } catch (e) {
    if (e instanceof Unsupported) return { ok: false, reason: "unsupported", detail: e.message };
    if (e instanceof Unreadable) return { ok: false, reason: "unreadable", detail: e.message };
    return { ok: false, reason: "unreadable", detail: "the container could not be walked" };
  }
}
