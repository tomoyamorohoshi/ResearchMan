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
