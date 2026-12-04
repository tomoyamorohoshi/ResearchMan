// WebGLテクスチャ用: 外部(https)画像は crossOrigin="anonymous" が必要、自サイト画像は不要。
// 実行: npx tsx --test src/lib/imageCors.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { needsCrossOrigin } from "./imageCors";

test("外部http(s)は true、相対パス/data/blobは false", () => {
  assert.equal(needsCrossOrigin("https://i.ytimg.com/vi/abc/hqdefault.jpg"), true);
  assert.equal(needsCrossOrigin("http://example.com/a.jpg"), true);
  assert.equal(needsCrossOrigin("//cdn.example.com/a.jpg"), true);
  assert.equal(needsCrossOrigin("/thumbnails/a.jpg"), false);
  assert.equal(needsCrossOrigin("data:image/png;base64,AAAA"), false);
  assert.equal(needsCrossOrigin(""), false);
});
