// charx2png core — turn a CHARX (Character Card V3 zip) into a PNG character card that apps importing PNG cards accept.
// The card JSON is embedded as the `ccv3` tEXt chunk (spec) plus a `chara` chunk for apps that only read V2.
// Runs locally; never uploads anything. Anything outside the supported subset is rejected.
export const VERSION = "0.1.0";
export const LIMITS = {
  maxInput: 200 * 1048576,
  maxEntries: 5000,
  maxCardJson: 16 * 1048576,
  maxImage: 50 * 1048576,
  maxPixels: 40e6,
};
import { CharxError } from "./errors.js";
import { listEntries, readEntryBytes } from "./zip.js";
export { CharxError };
const fail = (m) => {
  throw new CharxError(m);
};

// ---------- image sniffing ----------
export function sniff(b) {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (
    b.length > 12 &&
    String.fromCharCode(...b.subarray(0, 4)) === "RIFF" &&
    String.fromCharCode(...b.subarray(8, 12)) === "WEBP"
  )
    return "webp";
  if (b.length > 6 && String.fromCharCode(...b.subarray(0, 3)) === "GIF") return "gif";
  return null;
}

// width/height from the image header, read before any decoding (so a tiny file cannot demand a huge canvas)
export function imageSize(b, kind) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const has = (o, n) => o >= 0 && o + n <= b.length;
  if (kind === "png") {
    if (!has(16, 8) || String.fromCharCode(...b.subarray(12, 16)) !== "IHDR") return null;
    return [dv.getUint32(16), dv.getUint32(20)];
  }
  if (kind === "gif") {
    if (!has(6, 4)) return null;
    return [dv.getUint16(6, true), dv.getUint16(8, true)];
  }
  if (kind === "jpeg") {
    let p = 2;
    while (has(p, 4)) {
      if (b[p] !== 0xff) return null;
      const m = b[p + 1];
      if (m === 0xff) {
        p++;
        continue;
      }
      if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) {
        p += 2;
        continue;
      }
      if (m === 0xd9 || m === 0xda) return null;
      const len = dv.getUint16(p + 2);
      if (len < 2) return null;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        if (!has(p + 5, 4)) return null;
        return [dv.getUint16(p + 7), dv.getUint16(p + 5)];
      }
      p += 2 + len;
    }
    return null;
  }
  if (kind === "webp") {
    const f = String.fromCharCode(...b.subarray(12, 16));
    if (f === "VP8X" && has(24, 6))
      return [1 + (b[24] | (b[25] << 8) | (b[26] << 16)), 1 + (b[27] | (b[28] << 8) | (b[29] << 16))];
    if (f === "VP8L" && has(21, 4)) {
      const v = dv.getUint32(21, true);
      return [1 + (v & 0x3fff), 1 + ((v >> 14) & 0x3fff)];
    }
    if (f === "VP8 " && has(26, 4)) return [dv.getUint16(26, true) & 0x3fff, dv.getUint16(28, true) & 0x3fff];
    return null;
  }
  return null;
}

// ---------- card validation ----------
const V2_STR = [
  "name",
  "description",
  "personality",
  "scenario",
  "first_mes",
  "mes_example",
  "creator_notes",
  "system_prompt",
  "post_history_instructions",
  "creator",
  "character_version",
];
const V3_ONLY = [
  "assets",
  "nickname",
  "creator_notes_multilingual",
  "source",
  "group_only_greetings",
  "creation_date",
  "modification_date",
];
export function validateCard(card) {
  if (!card || typeof card !== "object" || Array.isArray(card))
    fail("card.json is not a character card object.");
  const d = card.data;
  if (!d || typeof d !== "object" || Array.isArray(d)) fail('card.json has no "data" object.');
  if (card.spec === "chara_card_v3") {
    if (typeof card.spec_version !== "string" || !/^3\.\d+$/.test(card.spec_version))
      fail(`Unsupported CCv3 spec_version (${JSON.stringify(card.spec_version)}).`);
  } else if (card.spec === "chara_card_v2") {
    if (card.spec_version !== "2.0")
      fail(`Unsupported CCv2 spec_version (${JSON.stringify(card.spec_version)}).`);
  } else
    fail('card.json is not a Character Card V3 or V2 (spec must be "chara_card_v3" or "chara_card_v2").');
  for (const k of V2_STR)
    if (typeof d[k] !== "string") fail(`card.json is missing the required text field "${k}".`);
  if (!d.name.trim()) fail("The card has no character name.");
  for (const k of ["alternate_greetings", "tags"])
    if (!Array.isArray(d[k]) || d[k].some((x) => typeof x !== "string"))
      fail(`card.json field "${k}" must be a list of strings.`);
  if (!d.extensions || typeof d.extensions !== "object" || Array.isArray(d.extensions))
    fail('card.json field "extensions" must be an object.');
  if (
    card.spec === "chara_card_v3" &&
    (!Array.isArray(d.group_only_greetings) || d.group_only_greetings.some((x) => typeof x !== "string"))
  )
    fail('card.json field "group_only_greetings" must be a list of strings.');
  if (d.assets !== undefined && !Array.isArray(d.assets)) fail('card.json field "assets" must be a list.');
  if (
    d.character_book !== undefined &&
    (typeof d.character_book !== "object" ||
      d.character_book === null ||
      !Array.isArray(d.character_book.entries))
  )
    fail("card.json has an invalid character_book (lorebook).");
}

// ---------- read the CHARX ----------
export async function readCharx(u8, limits = LIMITS) {
  if (u8.length > limits.maxInput)
    fail(`The file is larger than ${Math.round(limits.maxInput / 1048576)} MB.`);
  const buf = u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer;
  const list = listEntries(buf);
  if (list.length > limits.maxEntries) fail("The CHARX file has too many entries.");
  const entries = new Map(list.map((e) => [e.name, e]));
  const cardE = entries.get("card.json");
  if (!cardE) fail("card.json was not found at the root of the CHARX file.");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      await readEntryBytes(buf, cardE, limits.maxCardJson),
    );
  } catch (e) {
    if (e instanceof CharxError) throw e;
    fail("card.json is not valid UTF-8 text.");
  }
  let card;
  try {
    card = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    fail("card.json is not valid JSON.");
  }
  validateCard(card);
  const assets = Array.isArray(card.data.assets) ? card.data.assets : [];
  const icons = assets.filter((a) => a && a.type === "icon" && typeof a.uri === "string");
  const pick = icons.find((a) => typeof a.name === "string" && a.name.toLowerCase() === "main") || icons[0];
  let image = null,
    imageNote = "no icon asset in the card; a plain placeholder image is used";
  if (pick) {
    const m = /^(?:embeded|embedded):\/\/(.+)$/.exec(pick.uri) || /^__asset:(.+)$/.exec(pick.uri);
    if (m) {
      const path = m[1],
        e = entries.get(path);
      if (!e) imageNote = `the icon "${path}" is missing from the archive; a placeholder image is used`;
      else {
        const bytes = await readEntryBytes(buf, e, limits.maxImage),
          kind = sniff(bytes);
        if (!kind) imageNote = `the icon "${path}" is not a recognised image; a placeholder image is used`;
        else {
          const dims = imageSize(bytes, kind);
          if (!dims || !dims[0] || !dims[1])
            fail(`The icon "${path}" has a damaged or unreadable image header.`);
          if (dims[0] * dims[1] > limits.maxPixels)
            fail(`The icon "${path}" is too large (${dims[0]} × ${dims[1]} pixels).`);
          image = { bytes, kind, path, width: dims[0], height: dims[1] };
          imageNote = `avatar taken from ${path} (${kind}, ${dims[0]} × ${dims[1]})`;
        }
      }
    } else if (pick.uri === "ccdefault:")
      imageNote = "the card uses the default icon; a plain placeholder image is used";
    else
      imageNote =
        "the icon is a remote or data URL that this tool does not fetch; a placeholder image is used";
  }
  // output card: the chosen icon becomes the PNG image itself (ccdefault:), embedded assets that are not carried over are removed
  const embedded = (a) =>
    a && typeof a.uri === "string" && /^(?:embeded:\/\/|embedded:\/\/|__asset:)/.test(a.uri);
  const outAssets = [];
  let removed = 0;
  for (const a of assets) {
    if (a === pick && image) outAssets.push({ ...a, uri: "ccdefault:" });
    else if (embedded(a)) removed++;
    else outAssets.push(a);
  }
  const outCard = JSON.parse(JSON.stringify(card));
  if (card.data.assets !== undefined) outCard.data.assets = outAssets;
  return { card: outCard, image, imageNote, otherAssets: removed, entryCount: list.length };
}

// ---------- PNG writing ----------
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(b) {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const b64 = (s) => {
  const u = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(bin);
};
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length),
    dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
const tEXt = (key, val) => {
  const k = new TextEncoder().encode(key),
    v = new TextEncoder().encode(val);
  const d = new Uint8Array(k.length + 1 + v.length);
  d.set(k);
  d.set(v, k.length + 1);
  return chunk("tEXt", d);
};

// parse PNG chunks, validate CRC and order; drop any existing card chunks
export function pngChunks(png) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.length < 8 || sig.some((v, i) => png[i] !== v)) fail("The avatar is not a valid PNG.");
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const out = [];
  let p = 8,
    sawEnd = false;
  while (p < png.length) {
    if (p + 12 > png.length) fail("The avatar PNG is damaged (truncated chunk).");
    const len = dv.getUint32(p),
      type = String.fromCharCode(...png.subarray(p + 4, p + 8));
    if (p + 12 + len > png.length) fail("The avatar PNG is damaged (chunk outside the file).");
    if (crc32(png.subarray(p + 4, p + 8 + len)) !== dv.getUint32(p + 8 + len))
      fail(`The avatar PNG is damaged (bad CRC in ${type}).`);
    out.push({ type, bytes: png.subarray(p, p + 12 + len), data: png.subarray(p + 8, p + 8 + len) });
    p += 12 + len;
    if (type === "IEND") {
      sawEnd = true;
      break;
    }
  }
  if (!sawEnd || out[0].type !== "IHDR" || out[0].data.length !== 13)
    fail("The avatar PNG is damaged (missing or invalid IHDR, or missing IEND).");
  if (p !== png.length) fail("The avatar PNG is damaged (data after IEND).");
  if (out.filter((c) => c.type === "IHDR").length !== 1 || out.at(-1).data.length !== 0)
    fail("The avatar PNG is damaged (invalid IHDR/IEND).");
  const idat = out.map((c, i) => (c.type === "IDAT" ? i : -1)).filter((i) => i >= 0);
  if (!idat.length) fail("The avatar PNG has no image data (IDAT).");
  if (idat.at(-1) - idat[0] !== idat.length - 1)
    fail("The avatar PNG is damaged (IDAT chunks are not consecutive).");
  const w = new DataView(out[0].data.buffer, out[0].data.byteOffset, 13);
  if (!w.getUint32(0) || !w.getUint32(4)) fail("The avatar PNG has zero width or height.");
  return out;
}

// CCv3 spec: a backfilled V2 copy SHOULD carry a warning in creator_notes; V3-only fields are dropped
export const BACKFILL_WARNING =
  "This character card is Character Card V3, but it is loaded as a Character Card V2. Please use a Character Card V3 compatible application to use this character card properly.";
export function backfillV2(card) {
  const data = JSON.parse(JSON.stringify(card.data));
  for (const k of V3_ONLY) delete data[k];
  data.creator_notes = data.creator_notes ? BACKFILL_WARNING + "\n\n" + data.creator_notes : BACKFILL_WARNING;
  return { spec: "chara_card_v2", spec_version: "2.0", data };
}
const CARD_KEYS = new Set(["chara", "ccv3"]);
export function buildPng(png, card) {
  const chunks = pngChunks(png).filter(
    (c) =>
      !(
        c.type === "tEXt" &&
        CARD_KEYS.has(new TextDecoder("latin1").decode(c.data.subarray(0, Math.max(0, c.data.indexOf(0)))))
      ),
  );
  const add =
    card.spec === "chara_card_v3"
      ? [tEXt("chara", b64(JSON.stringify(backfillV2(card)))), tEXt("ccv3", b64(JSON.stringify(card)))]
      : [tEXt("chara", b64(JSON.stringify(card)))];
  const parts = [png.subarray(0, 8)];
  for (const c of chunks) {
    if (c.type === "IEND") parts.push(...add);
    parts.push(c.bytes);
  }
  const total = parts.reduce((s, x) => s + x.length, 0),
    out = new Uint8Array(total);
  let o = 0;
  for (const x of parts) {
    out.set(x, o);
    o += x.length;
  }
  return out;
}

// read the card back (for verification)
export function readPngCard(png) {
  const res = {};
  for (const c of pngChunks(png))
    if (c.type === "tEXt") {
      const z = c.data.indexOf(0),
        key = new TextDecoder("latin1").decode(c.data.subarray(0, z));
      if (CARD_KEYS.has(key)) {
        const bin = atob(new TextDecoder("latin1").decode(c.data.subarray(z + 1)));
        res[key] = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0))));
      }
    }
  return res;
}

// a 400x600 plain PNG placeholder (solid grey), generated without canvas
export async function placeholderPng(w = 400, h = 600) {
  const row = new Uint8Array(1 + w * 3).fill(0x9a);
  row[0] = 0;
  const raw = new Uint8Array(row.length * h);
  for (let y = 0; y < h; y++) raw.set(row, y * row.length);
  const cs = new CompressionStream("deflate");
  const z = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(cs)).arrayBuffer());
  const ihdr = new Uint8Array(13),
    dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const parts = [
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", z),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((s, x) => s + x.length, 0));
  let o = 0;
  for (const x of parts) {
    out.set(x, o);
    o += x.length;
  }
  return out;
}

// toPng: (bytes, kind) => Promise<Uint8Array PNG>; supplied by the page (canvas) for JPEG/WebP/GIF/AVIF avatars
export async function convert(u8, toPng, limits = LIMITS) {
  const r = await readCharx(u8, limits);
  let png;
  if (r.image && r.image.kind === "png")
    png = r.image.bytes; // header size already checked
  else if (r.image) {
    if (!toPng) fail(`The avatar is ${r.image.kind}; converting it needs a browser.`);
    png = await toPng(r.image.bytes, r.image.kind);
  } else png = await placeholderPng();
  const out = buildPng(png, r.card);
  return {
    bytes: out,
    name: r.card.data.name,
    imageNote: r.imageNote,
    otherAssets: r.otherAssets,
    hasLorebook: !!r.card.data.character_book,
  };
}
