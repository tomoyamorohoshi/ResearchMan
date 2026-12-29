// getTechById の単体テスト。実行: npx tsx --test src/lib/tech.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { getTechById } from "./tech";

test("非ASCII id を生の文字列で引ける", () => {
  assert.equal(getTechById("physarum-polycephalumによる東京鉄道網再現実験")?.id, "physarum-polycephalumによる東京鉄道網再現実験");
});

test("パーセントエンコードされた slug でも引ける", () => {
  assert.equal(getTechById(encodeURIComponent("physarum-polycephalumによる東京鉄道網再現実験"))?.id, "physarum-polycephalumによる東京鉄道網再現実験");
});

test("不正なエンコードや未知の id は undefined", () => {
  assert.equal(getTechById("%E0%A4%A"), undefined);
  assert.equal(getTechById("no-such-id"), undefined);
});
