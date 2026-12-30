// 一覧カード用縮小サムネ（/thumbnails-sm/*.webp）のパス組み立て・フォールバック判定の単体テスト。
// 実行: npx tsx --test src/lib/thumbSm.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { smThumbnailPath, pickThumbnailSrc } from "./thumbSm";
import { caseGraphAdapter } from "./caseGraphAdapter";
import { techGraphAdapter } from "./techGraphAdapter";
import type { Case } from "./cases";
import type { TechItem } from "./tech";

test("/thumbnails/<name>.jpg は /thumbnails-sm/<name>.webp になる", () => {
  assert.equal(smThumbnailPath("/thumbnails/abba-voyage.jpg"), "/thumbnails-sm/abba-voyage.webp");
});

test("大文字拡張子・jpeg も対応する", () => {
  assert.equal(smThumbnailPath("/thumbnails/a.JPG"), "/thumbnails-sm/a.webp");
  assert.equal(smThumbnailPath("/thumbnails/a.jpeg"), "/thumbnails-sm/a.webp");
});

test("tech / exhibition のサブディレクトリも縮小版にする", () => {
  assert.equal(smThumbnailPath("/thumbnails/tech/x.jpg"), "/thumbnails-sm/tech/x.webp");
  assert.equal(smThumbnailPath("/thumbnails/exhibition/x.jpeg"), "/thumbnails-sm/exhibition/x.webp");
});

test("その他のサブディレクトリ・外部URL・空・別接頭辞は null（縮小版なし）", () => {
  assert.equal(smThumbnailPath("/thumbnails/other/x.jpg"), null);
  assert.equal(smThumbnailPath("https://example.com/a.jpg"), null);
  assert.equal(smThumbnailPath("/thumbnails-graph/a.jpg"), null);
  assert.equal(smThumbnailPath(""), null);
  assert.equal(smThumbnailPath(undefined), null);
});

test("jpg/jpeg 以外の拡張子は null", () => {
  assert.equal(smThumbnailPath("/thumbnails/a.png"), null);
});

test("pickThumbnailSrc: 通常は縮小版、失敗後は元画像", () => {
  assert.equal(pickThumbnailSrc("/thumbnails/a.jpg", false), "/thumbnails-sm/a.webp");
  assert.equal(pickThumbnailSrc("/thumbnails/a.jpg", true), "/thumbnails/a.jpg");
});

test("pickThumbnailSrc: 縮小版が定義できないパスは常に元画像", () => {
  assert.equal(pickThumbnailSrc("/thumbnails/other/x.jpg", false), "/thumbnails/other/x.jpg");
  assert.equal(pickThumbnailSrc("https://e.com/a.jpg", false), "https://e.com/a.jpg");
});

test("pickThumbnailSrc: YouTubeホットリンク(i.ytimg.com)はそのまま使う（縮小版なし）", () => {
  const u = "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg";
  assert.equal(smThumbnailPath(u), null);
  assert.equal(pickThumbnailSrc(u, false), u);
});

test("3Dマップは、専用の小さい画像 → 縮小版 → 元画像 の順に使う", () => {
  const c = { id: "a", thumbnail: "/thumbnails/a.jpg" } as Case;
  assert.deepEqual(caseGraphAdapter.thumbSources(c), ["/thumbnails-graph/a.jpg", "/thumbnails-sm/a.webp", "/thumbnails/a.jpg"]);
  const y = { id: "y", thumbnail: "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg" } as Case;
  assert.deepEqual(caseGraphAdapter.thumbSources(y), ["/thumbnails-graph/y.jpg", y.thumbnail]);
  const t = { id: "t", thumbnail: "/thumbnails/tech/t.jpg" } as TechItem;
  assert.deepEqual(techGraphAdapter.thumbSources(t), ["/thumbnails-graph/tech/t.jpg", "/thumbnails-sm/tech/t.webp", "/thumbnails/tech/t.jpg"]);
});
