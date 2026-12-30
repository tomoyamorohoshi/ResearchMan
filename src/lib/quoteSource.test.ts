// 引用枠の出典表示（詳細ページ・3Dの右パネル共通）の単体テスト。
// 実行: npx tsx --test src/lib/quoteSource.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { isMissingYoutubeThumb, quoteSource } from "./quoteSource";

test("出典は、権利者名とリンク先のホスト名を並べる（www. は外す）", () => {
  assert.deepEqual(
    quoteSource({ thumbnail: "/thumbnails/a.jpg", link: "https://www.example.com/a?b=1", owner: "Peugeot" }),
    { label: "Peugeot（example.com）", href: "https://www.example.com/a?b=1" },
  );
});

test("権利者名が空ならホスト名だけにする", () => {
  assert.equal(quoteSource({ thumbnail: "/thumbnails/a.jpg", link: "https://example.com/", owner: " " })?.label, "example.com");
});

test("画像が YouTube のものなら、出典は YouTube の動画ページにする", () => {
  assert.deepEqual(
    quoteSource({ thumbnail: "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg", link: "https://example.com/", owner: "IKEA" }),
    { label: "IKEA（YouTube）", href: "https://www.youtube.com/watch?v=abcdefghijk" },
  );
});

test("リンクが URL でないときは、権利者名だけ（リンクなし）。両方無ければ null", () => {
  assert.deepEqual(quoteSource({ thumbnail: "/thumbnails/a.jpg", link: "", owner: "IKEA" }), { label: "IKEA", href: null });
  assert.deepEqual(quoteSource({ thumbnail: "/thumbnails/a.jpg", link: "javascript:alert(1)", owner: "IKEA" }), { label: "IKEA", href: null });
  assert.equal(quoteSource({ thumbnail: "/thumbnails/a.jpg", link: undefined, owner: "" }), null);
});

test("権利者名の後ろの括弧書き（補足）は出さない", () => {
  assert.equal(
    quoteSource({ thumbnail: "/thumbnails/tech/a.jpg", link: "https://github.com/a", owner: "Yuxue Yang ほか（ロゴ掲載）" })?.label,
    "Yuxue Yang ほか（github.com）",
  );
});

test("幅120pxの代用画像なら、消えた動画とみなす", () => {
  assert.equal(isMissingYoutubeThumb(120), true);
  assert.equal(isMissingYoutubeThumb(480), false);
  assert.equal(isMissingYoutubeThumb(0), false);
});

test("括弧の後ろにも名前が続くときは、削らずに全部出す", () => {
  const of = (owner: string) => quoteSource({ thumbnail: "/thumbnails/a.jpg", link: "", owner })?.label;
  assert.equal(of("Pepsi（ペプシ）× Shanghai Disney Resort"), "Pepsi（ペプシ）× Shanghai Disney Resort");
  assert.equal(of("法政大学・DFKI（独）・東京大学"), "法政大学・DFKI（独）・東京大学");
  assert.equal(of("（個人制作）"), "（個人制作）");
});
