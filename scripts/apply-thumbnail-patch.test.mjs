// 実行: node --test scripts/apply-thumbnail-patch.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPatch, mergeDone } from "./apply-thumbnail-patch.mjs";

const cases = () => [
  { id: "a", thumbnail: "/thumbnails/a.jpg", videoId: "" },
  { id: "b", thumbnail: "/thumbnails/b.jpg", videoId: "bbbbbbbbbbb" },
  { id: "c", thumbnail: "/thumbnails/c.jpg" },
];
const done = {
  a: { thumbnail: "https://i.ytimg.com/vi/xxxxxxxxxxx/hqdefault.jpg", videoId: "xxxxxxxxxxx" },
  b: { thumbnail: "https://i.ytimg.com/vi/bbbbbbbbbbb/hqdefault.jpg", videoId: "bbbbbbbbbbb" },
  zzz: { thumbnail: "/thumbnails/zzz.jpg", videoId: "" },
};

test("applyPatch: id キーで thumbnail/videoId だけ更新、他は不変、cases に無い id は skip", () => {
  const cs = cases();
  const r = applyPatch(cs, done);
  assert.equal(cs[0].thumbnail, done.a.thumbnail);
  assert.equal(cs[0].videoId, "xxxxxxxxxxx");
  assert.equal(cs[1].thumbnail, done.b.thumbnail);
  assert.equal(cs[2].thumbnail, "/thumbnails/c.jpg");
  assert.deepEqual({ applied: r.applied, missing: r.missing }, { applied: 2, missing: ["zzz"] });
});

test("applyPatch: 再実行しても同じ結果（冪等）、videoId 既存は空で上書きしない", () => {
  const cs = cases();
  applyPatch(cs, done);
  const snap = JSON.stringify(cs);
  const r = applyPatch(cs, { ...done, b: { thumbnail: done.b.thumbnail, videoId: "" } });
  assert.equal(JSON.stringify(cs), snap);
  assert.equal(r.applied, 0);
});

test("mergeDone: titlecard never overrides a non-titlecard record, regardless of order; later non-titlecard wins", () => {
  const real = { kind: "youtube", thumbnail: "https://i.ytimg.com/vi/xxxxxxxxxxx/hqdefault.jpg", videoId: "xxxxxxxxxxx" };
  const card = { kind: "titlecard", direction: "C", thumbnail: "/thumbnails/a.jpg" };
  const real2 = { kind: "official", thumbnail: "/thumbnails/a2.jpg" };
  const t1 = {}; mergeDone(t1, { a: real }); mergeDone(t1, { a: card });
  assert.deepEqual(t1.a, real);
  const t2 = {}; mergeDone(t2, { a: card }); mergeDone(t2, { a: real });
  assert.deepEqual(t2.a, real);
  const t3 = {}; mergeDone(t3, { a: card }); mergeDone(t3, { a: real }); mergeDone(t3, { a: real2 });
  assert.deepEqual(t3.a, real2);
  const t4 = {}; mergeDone(t4, { a: card, b: card });
  assert.deepEqual(Object.keys(t4), ["a", "b"]);
});
