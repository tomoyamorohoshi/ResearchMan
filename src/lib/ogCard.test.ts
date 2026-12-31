import test from "node:test";
import assert from "node:assert/strict";
import { fitBox, letterboxCrop, ogImageSources, ogTitle, summarySize } from "./ogCard";

test("題名から社内向けの注記を外す", () => {
  assert.equal(ogTitle("Toyota：安全運転フィルム（正式タイトル未確認）"), "Toyota：安全運転フィルム");
});
test("画像の候補: YouTube は大きい版→元、サイト内は origin 付き、http や空は使わない", () => {
  const hq = "https://i.ytimg.com/vi/VZAbb51ocic/hqdefault.jpg";
  assert.deepEqual(ogImageSources(hq, "https://a.test"), ["https://i.ytimg.com/vi/VZAbb51ocic/maxresdefault.jpg", hq]);
  assert.deepEqual(ogImageSources("/thumbnails/a.jpg", "https://a.test"), ["https://a.test/thumbnails/a.jpg"]);
  assert.deepEqual(ogImageSources("", "https://a.test"), []);
  assert.deepEqual(ogImageSources("http://x.test/a.jpg", "https://a.test"), []);
});
test("黒帯を外すのは YouTube の 4:3 だけ", () => {
  const hq = "https://i.ytimg.com/vi/VZAbb51ocic/hqdefault.jpg";
  assert.deepEqual(letterboxCrop(hq, 480, 360), { left: 0, top: 45, width: 480, height: 270 });
  assert.equal(letterboxCrop(hq, 1280, 720), null);
  assert.equal(letterboxCrop("https://a.test/thumbnails/a.jpg", 480, 360), null);
});
test("画像は比率を変えずに枠へ収める", () => {
  assert.deepEqual(fitBox(1600, 900, 660, 460), { width: 660, height: 371 });
  assert.deepEqual(fitBox(800, 1600, 660, 460), { width: 230, height: 460 });
});
test("一言は長いほど小さくする", () => {
  assert.ok(summarySize("あ".repeat(40)) > summarySize("あ".repeat(80)));
});
