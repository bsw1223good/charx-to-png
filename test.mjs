import assert from "node:assert/strict";
import zlib from "node:zlib";
import {
  convert,
  readCharx,
  readPngCard,
  pngChunks,
  placeholderPng,
  crc32,
  CharxError,
  imageSize,
  BACKFILL_WARNING,
} from "./core.js";

let n = 0;
const t = async (name, fn) => {
  try {
    await fn();
    n++;
  } catch (e) {
    console.log("FAIL:", name);
    console.log(e);
    process.exit(1);
  }
};
const rej = async (p, re) => {
  await assert.rejects(p, (e) => e instanceof CharxError && re.test(e.message));
};

// minimal zip writer: entries [{name, data, method(0|8), flags}]
export function zip(entries) {
  const locals = [],
    cds = [];
  let off = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8"),
      data = Buffer.from(e.data);
    const comp = (e.method ?? 8) === 8 ? zlib.deflateRawSync(data) : data;
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(e.flags ?? 0x800, 6);
    lh.writeUInt16LE(e.method ?? 8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(e.usize ?? data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(e.flags ?? 0x800, 8);
    cd.writeUInt16LE(e.method ?? 8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(e.usize ?? data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(off, 42);
    locals.push(lh, name, comp);
    cds.push(cd, name);
    off += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(cds),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(off, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, end]));
}
const card = (extra = {}) => ({
  spec: "chara_card_v3",
  spec_version: "3.0",
  data: {
    name: "Ünïcode Test ✓ 测试",
    description: "desc",
    first_mes: "hi",
    mes_example: "",
    personality: "",
    scenario: "",
    creator_notes: "",
    system_prompt: "",
    post_history_instructions: "",
    alternate_greetings: [],
    tags: [],
    creator: "t",
    character_version: "1",
    extensions: {},
    group_only_greetings: [],
    character_book: {
      entries: [
        { keys: ["a"], content: "lore", enabled: true, insertion_order: 0, use_regex: false, extensions: {} },
      ],
      extensions: {},
    },
    assets: [
      { type: "icon", uri: "embeded://assets/icon/images/main.png", name: "main", ext: "png" },
      { type: "emotion", uri: "embeded://assets/emotion/images/happy.png", name: "happy", ext: "png" },
    ],
    ...extra,
  },
});
const avatar = await placeholderPng(8, 12);

await t("converts a CHARX with a PNG icon; ccv3 and chara chunks round-trip", async () => {
  const z = zip([
    { name: "card.json", data: JSON.stringify(card()) },
    { name: "assets/icon/images/main.png", data: avatar, method: 0 },
    { name: "assets/emotion/images/happy.png", data: avatar },
  ]);
  const r = await convert(z);
  const back = readPngCard(r.bytes);
  const exp = card();
  exp.data.assets = [{ ...exp.data.assets[0], uri: "ccdefault:" }];
  assert.deepEqual(back.ccv3, exp);
  assert.equal(back.chara.spec, "chara_card_v2");
  assert.equal(back.chara.data.assets, undefined);
  assert.equal(back.chara.data.group_only_greetings, undefined);
  assert.ok(back.chara.data.creator_notes.startsWith(BACKFILL_WARNING));
  assert.deepEqual(back.chara.data.character_book, exp.data.character_book);
  assert.equal(r.otherAssets, 1);
  assert.ok(r.hasLorebook);
  assert.match(r.imageNote, /main\.png/);
  const types = pngChunks(r.bytes).map((c) => c.type);
  assert.equal(types[0], "IHDR");
  assert.equal(types.at(-1), "IEND");
  // image data identical to the avatar
  const idat = (b) =>
    Buffer.concat(
      pngChunks(b)
        .filter((c) => c.type === "IDAT")
        .map((c) => Buffer.from(c.data)),
    );
  assert.ok(idat(r.bytes).equals(idat(avatar)));
});
await t("existing chara/ccv3 chunks in the avatar are replaced, not duplicated", async () => {
  const first = (
    await convert(
      zip([
        { name: "card.json", data: JSON.stringify(card({ name: "Old" })) },
        { name: "assets/icon/images/main.png", data: avatar },
      ]),
    )
  ).bytes;
  const r = await convert(
    zip([
      { name: "card.json", data: JSON.stringify(card()) },
      { name: "assets/icon/images/main.png", data: first },
    ]),
  );
  assert.equal(pngChunks(r.bytes).filter((c) => c.type === "tEXt").length, 2);
  assert.equal(readPngCard(r.bytes).ccv3.data.name, card().data.name);
});
await t("non-PNG avatar uses the supplied converter; missing converter rejected", async () => {
  const jpg = Uint8Array.from([
    0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 20, 0, 10, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9,
  ]);
  const z = zip([
    { name: "card.json", data: JSON.stringify(card()) },
    { name: "assets/icon/images/main.png", data: jpg },
  ]);
  let called = null;
  const r = await convert(z, async (b, k) => {
    called = k;
    return avatar;
  });
  assert.equal(called, "jpeg");
  assert.ok(readPngCard(r.bytes).ccv3);
  await rej(convert(z), /needs a browser/);
});
await t("no icon / ccdefault / remote / missing icon -> placeholder with note", async () => {
  for (const [assets, re] of [
    [[], /no icon/],
    [[{ type: "icon", uri: "ccdefault:", name: "main" }], /default icon/],
    [[{ type: "icon", uri: "https://x/y.png", name: "main" }], /remote/],
    [[{ type: "icon", uri: "embeded://nope.png", name: "main" }], /missing/],
  ]) {
    const r = await convert(zip([{ name: "card.json", data: JSON.stringify(card({ assets })) }]));
    assert.match(r.imageNote, re);
    assert.ok(readPngCard(r.bytes).ccv3);
  }
});
await t("embedded:// spelling and first-icon fallback accepted", async () => {
  const r = await convert(
    zip([
      {
        name: "card.json",
        data: JSON.stringify(card({ assets: [{ type: "icon", uri: "embedded://a.png", name: "alt" }] })),
      },
      { name: "a.png", data: avatar },
    ]),
  );
  assert.match(r.imageNote, /a\.png/);
});
await t(
  "rejects: not zip, no card.json, bad JSON, not V3, no name, encrypted, unsupported method, damaged deflate, duplicate entry, size mismatch",
  async () => {
    await rej(convert(Uint8Array.from([1, 2, 3])), /not a valid ZIP/);
    await rej(convert(zip([{ name: "x.txt", data: "a" }])), /card\.json was not found/);
    await rej(convert(zip([{ name: "card.json", data: "{bad" }])), /not valid JSON/);
    await rej(
      convert(zip([{ name: "card.json", data: JSON.stringify({ spec: "tavern", data: { name: "a" } }) }])),
      /Character Card V3 or V2/,
    );
    await rej(
      convert(zip([{ name: "card.json", data: JSON.stringify(card({ name: " " })) }])),
      /no character name/,
    );
    await rej(convert(zip([{ name: "card.json", data: JSON.stringify(card()), flags: 1 }])), /[Ee]ncrypted/);
    await rej(
      convert(zip([{ name: "card.json", data: JSON.stringify(card()), method: 12 }])),
      /[Uu]nsupported compression/,
    );
    const z = zip([{ name: "card.json", data: JSON.stringify(card()) }]);
    const bad = z.slice();
    bad[40] ^= 0xff;
    bad[41] ^= 0xff;
    bad[42] ^= 0xff;
    await rej(convert(bad), /[Dd]amaged|not valid JSON|checksum/);
    await rej(
      convert(
        zip([
          { name: "card.json", data: JSON.stringify(card()) },
          { name: "card.json", data: "{}" },
        ]),
      ),
      /twice/,
    );
    await rej(
      convert(zip([{ name: "card.json", data: JSON.stringify(card()), usize: 5 }])),
      /size mismatch|too large/,
    );
  },
);
await t("rejects damaged avatar PNG (bad CRC)", async () => {
  const bad = avatar.slice();
  bad[29] ^= 1;
  await rej(
    convert(
      zip([
        { name: "card.json", data: JSON.stringify(card()) },
        { name: "assets/icon/images/main.png", data: bad },
      ]),
    ),
    /bad CRC/,
  );
});
await t("size limits enforced", async () => {
  const z = zip([{ name: "card.json", data: JSON.stringify(card()) }]);
  await rej(convert(z, null, { maxInput: 10, maxEntries: 10, maxCardJson: 10, maxImage: 10 }), /larger than/);
  await rej(
    convert(z, null, { maxInput: 1e9, maxEntries: 10, maxCardJson: 10, maxImage: 10, maxPixels: 10 }),
    /too large/,
  );
});
await t("V2 card.json in a CHARX -> chara chunk only; MAIN icon name case-insensitive", async () => {
  const c2 = {
    spec: "chara_card_v2",
    spec_version: "2.0",
    data: {
      ...card().data,
      assets: [
        { type: "icon", uri: "embeded://i.png", name: "MAIN" },
        { type: "icon", uri: "embeded://j.png", name: "x" },
      ],
    },
  };
  const r = await convert(
    zip([
      { name: "card.json", data: JSON.stringify(c2) },
      { name: "i.png", data: avatar },
      { name: "j.png", data: avatar },
    ]),
  );
  const back = readPngCard(r.bytes);
  assert.equal(back.ccv3, undefined);
  assert.equal(back.chara.spec, "chara_card_v2");
  assert.deepEqual(back.chara.data.assets, [{ type: "icon", uri: "ccdefault:", name: "MAIN" }]);
  assert.match(r.imageNote, /i\.png/);
  assert.equal(r.otherAssets, 1);
});

// ---- R2 regression (GPT R1) ----
await t(
  "CHARX-01/02: CRC, name/method disagreement, trailing data and declared size are enforced",
  async () => {
    const good = zip([{ name: "card.json", data: JSON.stringify(card()) }]);
    const crcBad = good.slice();
    const dv = new DataView(crcBad.buffer);
    const cd = crcBad.length - 22 - (46 + 9);
    dv.setUint32(cd + 16, 1, true);
    dv.setUint32(14, 1, true);
    await rej(convert(crcBad), /checksum/);
    const trail = new Uint8Array([...good, 1, 2, 3]);
    await rej(convert(trail), /not a valid ZIP|after the archive end/);
    const bomb = zip([{ name: "card.json", data: " ".repeat(50000) + JSON.stringify(card()) }]);
    await rej(
      convert(bomb, null, {
        maxInput: 1e9,
        maxEntries: 10,
        maxCardJson: 1000,
        maxImage: 1e6,
        maxPixels: 1e6,
      }),
      /too large/,
    );
    const lie = zip([{ name: "card.json", data: " ".repeat(5000) + JSON.stringify(card()), usize: 10 }]);
    await rej(convert(lie), /too large|size mismatch/);
  },
);
await t("CHARX-03: image header size checked before decoding, for every format", async () => {
  const bigPng = avatar.slice();
  new DataView(bigPng.buffer).setUint32(16, 100000);
  new DataView(bigPng.buffer).setUint32(20, 100000);
  await rej(
    convert(
      zip([
        { name: "card.json", data: JSON.stringify(card()) },
        { name: "assets/icon/images/main.png", data: bigPng },
      ]),
    ),
    /too large .*pixels/,
  );
  const jpgBig = Uint8Array.from([
    0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0xff, 0xff, 0xff, 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff,
    0xd9,
  ]);
  let called = false;
  await rej(
    convert(
      zip([
        { name: "card.json", data: JSON.stringify(card()) },
        { name: "assets/icon/images/main.png", data: jpgBig },
      ]),
      async () => {
        called = true;
        return avatar;
      },
    ),
    /too large/,
  );
  assert.equal(called, false);
  await rej(
    convert(
      zip([
        { name: "card.json", data: JSON.stringify(card()) },
        { name: "assets/icon/images/main.png", data: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2]) },
      ]),
      async () => avatar,
    ),
    /damaged or unreadable/,
  );
  assert.deepEqual(imageSize(Uint8Array.from([71, 73, 70, 56, 57, 97, 10, 0, 20, 0]), "gif"), [10, 20]);
  const vp8x = new Uint8Array(30);
  vp8x.set([82, 73, 70, 70], 0);
  vp8x.set([87, 69, 66, 80, 86, 80, 56, 88], 8);
  vp8x.set([99, 0, 0, 49, 0, 0], 24);
  assert.deepEqual(imageSize(vp8x, "webp"), [100, 50]);
});
await t(
  "CHARX-04: chosen icon becomes ccdefault:, omitted embedded assets removed, remote assets kept",
  async () => {
    const c = card({
      assets: [
        { type: "icon", uri: "embeded://assets/icon/images/main.png", name: "main", ext: "png" },
        { type: "emotion", uri: "embeded://e.png", name: "e", ext: "png" },
        { type: "background", uri: "https://example.com/bg.png", name: "bg", ext: "png" },
      ],
    });
    const r = await convert(
      zip([
        { name: "card.json", data: JSON.stringify(c) },
        { name: "assets/icon/images/main.png", data: avatar },
        { name: "e.png", data: avatar },
      ]),
    );
    assert.deepEqual(
      readPngCard(r.bytes).ccv3.data.assets.map((a) => a.uri),
      ["ccdefault:", "https://example.com/bg.png"],
    );
    assert.equal(r.otherAssets, 1);
    const r2 = await convert(
      zip([
        {
          name: "card.json",
          data: JSON.stringify(
            card({ assets: [{ type: "icon", uri: "embeded://missing.png", name: "main" }] }),
          ),
        },
      ]),
    );
    assert.deepEqual(readPngCard(r2.bytes).ccv3.data.assets, []); // icon not used as image -> its dangling reference is removed
  },
);
await t("CHARX-05: required fields and versions validated", async () => {
  const bad = async (mut, re) => {
    const c = card();
    mut(c);
    await rej(convert(zip([{ name: "card.json", data: JSON.stringify(c) }])), re);
  };
  await bad((c) => {
    c.spec_version = "4.0";
  }, /spec_version/);
  await bad((c) => {
    delete c.data.first_mes;
  }, /first_mes/);
  await bad((c) => {
    c.data.tags = "x";
  }, /tags/);
  await bad((c) => {
    c.data.extensions = [];
  }, /extensions/);
  await bad((c) => {
    delete c.data.group_only_greetings;
  }, /group_only_greetings/);
  await bad((c) => {
    c.data.character_book = { entries: 5 };
  }, /character_book/);
  await bad((c) => {
    c.spec = "chara_card_v2";
    c.spec_version = "3.0";
  }, /CCv2 spec_version/);
});

// ---- R3 regression (GPT R2) ----
await t("CHARX-R2-01: AVIF icons are not recognised (placeholder used, no decoder call)", async () => {
  const avif = new Uint8Array(40);
  avif.set([0, 0, 0, 24, 102, 116, 121, 112, 97, 118, 105, 102]);
  let called = false;
  const r = await convert(
    zip([
      { name: "card.json", data: JSON.stringify(card()) },
      { name: "assets/icon/images/main.png", data: avif },
    ]),
    async () => {
      called = true;
      return avatar;
    },
  );
  assert.equal(called, false);
  assert.match(r.imageNote, /not a recognised image/);
});
await t("CHARX-R2-02: PNG without IDAT / with trailing data / non-consecutive IDAT rejected", async () => {
  const ch = pngChunks(avatar);
  const cat = (...xs) => {
    const o = new Uint8Array(xs.reduce((s, x) => s + x.length, 0));
    let p = 0;
    for (const x of xs) {
      o.set(x, p);
      p += x.length;
    }
    return o;
  };
  const sig = avatar.subarray(0, 8),
    ihdr = ch[0].bytes,
    idat = ch.find((c) => c.type === "IDAT").bytes,
    iend = ch.at(-1).bytes;
  const wrap = (png) =>
    convert(
      zip([
        { name: "card.json", data: JSON.stringify(card()) },
        { name: "assets/icon/images/main.png", data: png },
      ]),
    );
  await rej(wrap(cat(sig, ihdr, iend)), /no image data/);
  await rej(wrap(cat(sig, ihdr, idat, iend, Uint8Array.from([1, 2]))), /after IEND/);
  const text = (await convert(zip([{ name: "card.json", data: JSON.stringify(card()) }]))).bytes;
  const tchunk = pngChunks(text).find((c) => c.type === "tEXt").bytes;
  await rej(wrap(cat(sig, ihdr, idat, tchunk, idat, iend)), /not consecutive/);
});
if (process.env.SAMPLE)
  await t("real sample " + process.env.SAMPLE, async () => {
    const fs = await import("node:fs");
    const r = await convert(new Uint8Array(fs.readFileSync(process.env.SAMPLE)), async () => avatar);
    console.log(
      JSON.stringify({
        name: r.name,
        note: r.imageNote,
        other: r.otherAssets,
        lore: r.hasLorebook,
        bytes: r.bytes.length,
      }),
    );
    if (process.env.OUT) fs.writeFileSync(process.env.OUT, r.bytes);
  });
console.log(`ALL OK (${n} tests)`);
