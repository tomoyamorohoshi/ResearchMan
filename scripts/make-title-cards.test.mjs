import test from "node:test";
import assert from "node:assert/strict";
import {
  hashId, colorFromId, contrast, textWidth, wrapLines, fitText, wordsFit, normalizeCase, splitTitle,
  patternFromId, specA, specB, specC, metaLine, accentFor, SAFE_W,
} from "./make-title-cards.mjs";

test("hashId / colorFromId are deterministic and differ per id", () => {
  assert.equal(hashId("abc"), hashId("abc"));
  assert.notEqual(hashId("abc"), hashId("abd"));
  assert.deepEqual(colorFromId("x-1"), colorFromId("x-1"));
  assert.notEqual(colorFromId("x-1").hex, colorFromId("x-2").hex);
});

test("colorFromId keeps white text readable (contrast >= 4.5) for many ids", () => {
  for (let i = 0; i < 500; i++) assert.ok(contrast(colorFromId("id-" + i).rgb, [255, 255, 255]) >= 4.5, "id-" + i);
});

test("patternFromId is deterministic (144 tiles)", () => {
  const a = patternFromId("same"), b = patternFromId("same");
  assert.deepEqual(a, b);
  assert.equal(a.tiles.length, 16 * 9);
  assert.notDeepEqual(a.tiles, patternFromId("other").tiles);
});

test("textWidth: CJK is wider than Latin; combining marks are zero", () => {
  assert.ok(textWidth("日本", 100) > textWidth("ab", 100));
  assert.equal(textWidth("́", 100), 0);
});

test("fitText: short title gets max size, long title shrinks, result fits the box", () => {
  const box = { maxW: SAFE_W, maxH: 340, maxFs: 100, minFs: 32, lineHeight: 1.08, maxLines: 6 };
  const short = fitText("Saylists", box);
  const long = fitText("A ".repeat(80) + "very long campaign title", box);
  assert.equal(short.fs, 100);
  assert.ok(long.fs < short.fs);
  assert.ok(long.lineCount * long.fs * 1.08 <= 340 || long.truncated);
});

test("fitText: never exceeds minFs/maxLines and flags truncation for absurd text", () => {
  const r = fitText("word ".repeat(400), { maxW: 400, maxH: 120, maxFs: 40, minFs: 20, lineHeight: 1.2, maxLines: 3 });
  assert.equal(r.truncated, true);
  assert.ok(r.lineCount <= 3);
  assert.equal(r.fs, 20);
});

test("fitText: does not split a Latin word mid-word when a smaller size avoids it", () => {
  const r = fitText("VOLKSWAGEN", { maxW: SAFE_W, maxH: 300, maxFs: 124, minFs: 44, lineHeight: 1, maxLines: 4 });
  assert.equal(r.lineCount, 1);
  assert.ok(wordsFit("VOLKSWAGEN", r.fs, SAFE_W));
});

test("wrapLines handles unspaced CJK/Thai by character", () => {
  const lines = wrapLines("あ".repeat(30), 40, 400);
  assert.ok(lines.length >= 3);
  assert.equal(lines.join(""), "あ".repeat(30));
  assert.equal(fitText("ความรักไม่มีวันหมดอายุ", { maxW: 300, maxH: 200, maxFs: 40, minFs: 20 }).truncated, false);
});

test("splitTitle splits trailing parenthetical (full/half width)", () => {
  assert.deepEqual(splitTitle("THE BIRTHDAY MURDERS（Longlegs ARG）"), { main: "THE BIRTHDAY MURDERS", sub: "Longlegs ARG" });
  assert.deepEqual(splitTitle("Señaléticas (Volvo Trucks Chile)"), { main: "Señaléticas", sub: "Volvo Trucks Chile" });
  assert.deepEqual(splitTitle("Come Back"), { main: "Come Back", sub: "" });
});

test("normalizeCase tolerates null/empty/odd types", () => {
  for (const bad of [null, undefined, {}, { id: 5, title: null, client: 3, categories: "x", regions: null, year: 2020 }]) {
    const n = normalizeCase(bad);
    assert.ok(n.title.length > 0);
    assert.equal(typeof n.id, "string");
  }
  assert.equal(normalizeCase({}).title, "Unknown");
  assert.equal(normalizeCase({ id: "foo-bar-2020" }).title, "Foo Bar");
  assert.equal(normalizeCase({ id: "a", title: "T", award: "（受賞情報なし）" }).award, "");
  assert.equal(normalizeCase({ id: "a", title: "T", award: "D&AD 2011 Wood Pencil" }).level.label, "WOOD PENCIL");
  assert.equal(normalizeCase({ id: "a", title: "T", client: "Neon Films（Longlegs）" }).client, "Neon Films");
});

test("metaLine skips missing fields; accentFor is stable", () => {
  assert.equal(metaLine({ client: "A", agency: "", year: "2020", region: "" }), "A  ·  2020");
  assert.equal(metaLine({}), "");
  const n = normalizeCase({ id: "a", title: "T", categories: ["Film"] });
  assert.equal(accentFor(n), accentFor(n));
});

test("specs for a fully empty case still render (no throw, non-empty title)", () => {
  for (const f of [specA, specB, specC]) {
    const s = f({});
    assert.ok(s.id);
    assert.ok(((s.head?.text || s.title?.text) ?? "").length > 0);
  }
});

// ───────── 本番モード (produceTitleCards / undoTitleCards) ─────────
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { produceTitleCards, undoTitleCards, manifestPath, statePath } from "./make-title-cards.mjs";
import { applyPatch } from "./apply-thumbnail-patch.mjs";

const solid = (w, h, hex) => sharp({ create: { width: w, height: h, channels: 3, background: hex } });
const fakeRender = (hex = "#336699") => async () => ({ png: await solid(1280, 720, hex).png().toBuffer(), overflow: [] });

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tc-"));
  const publicDir = path.join(root, "public"), archiveDir = path.join(root, "archive");
  for (const d of ["thumbnails", "thumbnails-sm", "thumbnails-graph"]) fs.mkdirSync(path.join(publicDir, d), { recursive: true });
  await solid(100, 60, "#ff0000").jpeg().toFile(path.join(publicDir, "thumbnails", "a.jpg"));
  await solid(48, 27, "#ff0000").webp().toFile(path.join(publicDir, "thumbnails-sm", "a.webp"));
  await solid(256, 256, "#ff0000").jpeg().toFile(path.join(publicDir, "thumbnails-graph", "a.jpg"));
  const cases = [{ id: "a", title: "Alpha", client: "X" }, { id: "b", title: "Beta", client: "Y" }];
  return { root, publicDir, archiveDir, cases };
}
const read = (p) => fs.readFileSync(p);

test("produce: writes jpg 1280x720 / sm webp 480w / graph 256 square, archives old files, writes manifest+state", async () => {
  const f = await fixture();
  const old = read(path.join(f.publicDir, "thumbnails", "a.jpg"));
  const r = await produceTitleCards({ ids: ["a", "b"], cases: f.cases, direction: "C", publicDir: f.publicDir, archiveDir: f.archiveDir, renderPng: fakeRender() });
  const m1 = await sharp(path.join(f.publicDir, "thumbnails", "a.jpg")).metadata();
  assert.deepEqual([m1.format, m1.width, m1.height], ["jpeg", 1280, 720]);
  const m2 = await sharp(path.join(f.publicDir, "thumbnails-sm", "b.webp")).metadata();
  assert.deepEqual([m2.format, m2.width], ["webp", 480]);
  const m3 = await sharp(path.join(f.publicDir, "thumbnails-graph", "b.jpg")).metadata();
  assert.deepEqual([m3.width, m3.height], [256, 256]);
  assert.deepEqual(read(path.join(f.archiveDir, "thumbnails", "a.jpg")), old);
  assert.ok(fs.existsSync(path.join(f.archiveDir, "thumbnails-sm", "a.webp")));
  assert.ok(fs.existsSync(path.join(f.archiveDir, "thumbnails-graph", "a.jpg")));
  const man = JSON.parse(read(manifestPath(f.archiveDir)));
  assert.equal(man.entries.a.direction, "C");
  assert.equal(man.entries.a.archived.length, 3);
  assert.equal(man.entries.b.archived.length, 0);
  assert.equal(man.entries.a.files.length, 3);
  const st = JSON.parse(read(statePath(f.archiveDir)));
  assert.deepEqual(st.done.a, { kind: "titlecard", direction: "C", thumbnail: "/thumbnails/a.jpg" });
  assert.deepEqual(r.written, ["a", "b"]);
});

test("produce: rerun is idempotent, does not re-archive its own output, updates direction", async () => {
  const f = await fixture();
  const old = read(path.join(f.publicDir, "thumbnails", "a.jpg"));
  const args = { ids: ["a"], cases: f.cases, publicDir: f.publicDir, archiveDir: f.archiveDir };
  await produceTitleCards({ ...args, direction: "C", renderPng: fakeRender("#336699") });
  await produceTitleCards({ ...args, direction: "B", renderPng: fakeRender("#993366") });
  assert.deepEqual(read(path.join(f.archiveDir, "thumbnails", "a.jpg")), old);
  const man = JSON.parse(read(manifestPath(f.archiveDir)));
  assert.equal(man.entries.a.direction, "B");
  assert.equal(man.entries.a.archived.length, 3);
  assert.equal(fs.readdirSync(path.join(f.archiveDir, "thumbnails")).length, 1);
  assert.equal(JSON.parse(read(statePath(f.archiveDir))).done.a.direction, "B");
});

test("produce: ids missing from cases are skipped and reported; an existing archive file is never overwritten", async () => {
  const f = await fixture();
  fs.mkdirSync(path.join(f.archiveDir, "thumbnails"), { recursive: true });
  fs.writeFileSync(path.join(f.archiveDir, "thumbnails", "a.jpg"), "EARLIER-ARCHIVE");
  const r = await produceTitleCards({ ids: ["a", "nope"], cases: f.cases, direction: "C", publicDir: f.publicDir, archiveDir: f.archiveDir, renderPng: fakeRender() });
  assert.deepEqual(r.skipped, ["nope"]);
  assert.equal(read(path.join(f.archiveDir, "thumbnails", "a.jpg")).toString(), "EARLIER-ARCHIVE");
  const man = JSON.parse(read(manifestPath(f.archiveDir)));
  const rec = man.entries.a.archived.find((x) => x.to.includes("thumbnails" + path.sep) || x.to.includes("thumbnails/"));
  assert.ok(fs.existsSync(path.resolve(f.archiveDir, rec.to))); // manifest の to は archiveDir 相対
  assert.notEqual(path.basename(rec.to), "a.jpg");
});

test("undo: restores archived originals, deletes files that had no original, clears manifest", async () => {
  const f = await fixture();
  const old = read(path.join(f.publicDir, "thumbnails", "a.jpg"));
  await produceTitleCards({ ids: ["a", "b"], cases: f.cases, direction: "C", publicDir: f.publicDir, archiveDir: f.archiveDir, renderPng: fakeRender() });
  const u = await undoTitleCards({ publicDir: f.publicDir, archiveDir: f.archiveDir });
  assert.deepEqual(read(path.join(f.publicDir, "thumbnails", "a.jpg")), old);
  assert.equal((await sharp(path.join(f.publicDir, "thumbnails-sm", "a.webp")).metadata()).width, 48);
  assert.ok(!fs.existsSync(path.join(f.publicDir, "thumbnails", "b.jpg")));
  assert.ok(!fs.existsSync(path.join(f.publicDir, "thumbnails-graph", "b.jpg")));
  assert.deepEqual(JSON.parse(read(manifestPath(f.archiveDir))).entries, {});
  assert.equal(u.restored, 3);
  assert.equal(u.removed, 6); // 書いた6ファイル(a:3, b:3)を全削除してから a の旧3ファイルを戻す
});

test("apply-thumbnail-patch accepts the titlecard state record unchanged", () => {
  const cs = [{ id: "a", thumbnail: "https://example.com/x.png" }];
  const r = applyPatch(cs, { a: { kind: "titlecard", direction: "C", thumbnail: "/thumbnails/a.jpg" } });
  assert.equal(cs[0].thumbnail, "/thumbnails/a.jpg");
  assert.equal(r.applied, 1);
});

/* ───────── 再実行安全性(レビュー指摘) ───────── */

test("produce: a failing id is rolled back, earlier ids stay recorded (manifest+state written per id), run rejects", async () => {
  const f = await fixture();
  const bFiles = ["thumbnails/b.jpg", "thumbnails-sm/b.webp", "thumbnails-graph/b.jpg"].map((p) => path.join(f.publicDir, p));
  const render = async (d, c) => (c.id === "b" ? { png: Buffer.from("not a png"), overflow: [] } : { png: await solid(1280, 720, "#336699").png().toBuffer(), overflow: [] });
  const cases = [...f.cases, { id: "c", title: "Gamma", client: "Z" }];
  await assert.rejects(produceTitleCards({ ids: ["a", "b", "c"], cases, direction: "C", publicDir: f.publicDir, archiveDir: f.archiveDir, renderPng: render }));
  const man = JSON.parse(read(manifestPath(f.archiveDir)));
  assert.deepEqual(Object.keys(man.entries), ["a"]);
  assert.deepEqual(Object.keys(JSON.parse(read(statePath(f.archiveDir))).done), ["a"]);
  for (const p of bFiles) assert.ok(!fs.existsSync(p), p);
  assert.deepEqual(fs.readdirSync(path.join(f.publicDir, "thumbnails")).filter((n) => n.includes(".tmp")), []);
});

test("produce: a failing id with an existing original gets that original back", async () => {
  const f = await fixture();
  const old = read(path.join(f.publicDir, "thumbnails", "a.jpg"));
  const render = async () => ({ png: Buffer.from("junk"), overflow: [] });
  await assert.rejects(produceTitleCards({ ids: ["a"], cases: f.cases, direction: "C", publicDir: f.publicDir, archiveDir: f.archiveDir, renderPng: render }));
  assert.deepEqual(read(path.join(f.publicDir, "thumbnails", "a.jpg")), old);
  assert.ok(fs.existsSync(path.join(f.publicDir, "thumbnails-sm", "a.webp")));
});

test("produce: corrupt manifest / state fails loudly with a backup, nothing is overwritten", async () => {
  for (const which of ["manifest", "state"]) {
    const f = await fixture();
    const p = which === "manifest" ? manifestPath(f.archiveDir) : statePath(f.archiveDir);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "{ broken");
    await assert.rejects(produceTitleCards({ ids: ["a"], cases: f.cases, direction: "C", publicDir: f.publicDir, archiveDir: f.archiveDir, renderPng: fakeRender() }), /parse|JSON/i);
    assert.equal(read(p).toString(), "{ broken");
    assert.ok(fs.readdirSync(path.dirname(p)).some((n) => n.includes(".corrupt-")));
  }
});

test("produce: refuses ids in blockedIds, youtube-hotlink or videoId cases unless force; own previous cards are exempt from the case check", async () => {
  const f = await fixture();
  const cases = [
    { id: "a", title: "A" },
    { id: "yt", title: "Y", thumbnail: "https://i.ytimg.com/vi/aaaaaaaaaaa/hqdefault.jpg" },
    { id: "vid", title: "V", thumbnail: "/thumbnails/vid.jpg", videoId: "bbbbbbbbbbb" },
    { id: "blk", title: "B" },
  ];
  const args = { ids: ["a", "yt", "vid", "blk"], cases, direction: "C", publicDir: f.publicDir, archiveDir: f.archiveDir, renderPng: fakeRender(), blockedIds: new Set(["blk"]) };
  const r = await produceTitleCards(args);
  assert.deepEqual(r.written, ["a"]);
  assert.deepEqual(r.refused.map((x) => x.id).sort(), ["blk", "vid", "yt"]);
  assert.ok(!fs.existsSync(path.join(f.publicDir, "thumbnails", "yt.jpg")));
  const r2 = await produceTitleCards({ ...args, force: true });
  assert.deepEqual(r2.written.sort(), ["a", "blk", "vid", "yt"]);
  assert.deepEqual(r2.refused, []);
  // 自分が書いた ids は case チェックを免除(videoId が付いていても再実行できる)
  const r3 = await produceTitleCards({ ...args, blockedIds: new Set() });
  assert.deepEqual(r3.refused, []);
});

test("produce: on rerun a foreign file now in public (hash differs from the manifest) is archived before overwrite", async () => {
  const f = await fixture();
  const args = { ids: ["a"], cases: f.cases, direction: "C", publicDir: f.publicDir, archiveDir: f.archiveDir };
  await produceTitleCards({ ...args, renderPng: fakeRender("#336699") });
  const foreign = path.join(f.publicDir, "thumbnails", "a.jpg");
  await solid(100, 60, "#00ff00").jpeg().toFile(foreign);
  const foreignBytes = read(foreign);
  await produceTitleCards({ ...args, renderPng: fakeRender("#993366") });
  const man = JSON.parse(read(manifestPath(f.archiveDir)));
  const rec = man.entries.a.archived.find((x) => read(path.join(f.archiveDir, x.to)).equals(foreignBytes));
  assert.ok(rec, "foreign file archived");
  const u = await undoTitleCards({ publicDir: f.publicDir, archiveDir: f.archiveDir });
  assert.ok(u.restored >= 1);
});

test("manifest paths are relative; undo works with different --public/--archive roots", async () => {
  const f = await fixture();
  const old = read(path.join(f.publicDir, "thumbnails", "a.jpg"));
  await produceTitleCards({ ids: ["a", "b"], cases: f.cases, direction: "C", publicDir: f.publicDir, archiveDir: f.archiveDir, renderPng: fakeRender() });
  const man = JSON.parse(read(manifestPath(f.archiveDir)));
  for (const e of Object.values(man.entries)) {
    for (const p of e.files) assert.ok(!path.isAbsolute(p), p);
    for (const x of e.archived) { assert.ok(!path.isAbsolute(x.from), x.from); assert.ok(!path.isAbsolute(x.to), x.to); }
  }
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), "tc2-"));
  const pub2 = path.join(root2, "public"), arc2 = path.join(root2, "archive");
  fs.cpSync(f.publicDir, pub2, { recursive: true });
  fs.cpSync(f.archiveDir, arc2, { recursive: true });
  await undoTitleCards({ publicDir: pub2, archiveDir: arc2 });
  assert.deepEqual(read(path.join(pub2, "thumbnails", "a.jpg")), old);
  assert.ok(!fs.existsSync(path.join(pub2, "thumbnails", "b.jpg")));
  assert.ok(fs.existsSync(path.join(f.publicDir, "thumbnails", "b.jpg")), "original root untouched");
});

test("undo also removes the ids from run-state-titlecards.json done", async () => {
  const f = await fixture();
  await produceTitleCards({ ids: ["a", "b"], cases: f.cases, direction: "C", publicDir: f.publicDir, archiveDir: f.archiveDir, renderPng: fakeRender() });
  const st = JSON.parse(read(statePath(f.archiveDir)));
  st.done.other = { kind: "titlecard", thumbnail: "/thumbnails/other.jpg" };
  fs.writeFileSync(statePath(f.archiveDir), JSON.stringify(st));
  await undoTitleCards({ publicDir: f.publicDir, archiveDir: f.archiveDir });
  assert.deepEqual(Object.keys(JSON.parse(read(statePath(f.archiveDir))).done), ["other"]);
});

test("undo still understands legacy manifests with absolute paths", async () => {
  const f = await fixture();
  await produceTitleCards({ ids: ["a"], cases: f.cases, direction: "C", publicDir: f.publicDir, archiveDir: f.archiveDir, renderPng: fakeRender() });
  const mp = manifestPath(f.archiveDir);
  const man = JSON.parse(read(mp));
  const e = man.entries.a;
  e.files = e.files.map((p) => path.resolve(f.publicDir, p));
  e.archived = e.archived.map((x) => ({ from: path.resolve(f.publicDir, x.from), to: path.resolve(f.archiveDir, x.to) }));
  fs.writeFileSync(mp, JSON.stringify(man));
  const u = await undoTitleCards({ publicDir: f.publicDir, archiveDir: f.archiveDir });
  assert.equal(u.restored, 3);
});
