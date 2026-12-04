// 実行: node --test scripts/apply-thumbnail-patch.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPatch } from "./apply-thumbnail-patch.mjs";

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
