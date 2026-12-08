// 「主会場 ほか〜各所」形式の会場名の照合（前橋国際芸術祭2026: アーツ前橋 ほか前橋市内各所）。
// 実行: node --test scripts/lib/venue-partial.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { venueAppearsInText } from "./exhibition-build.mjs";

test("venueAppearsInText: 「主会場 ほか〜各所」は主会場名の一致で通す", () => {
  assert.equal(venueAppearsInText("会場 アーツ前橋 ほか前橋市内", "アーツ前橋 ほか前橋市内各所"), true);
  assert.equal(venueAppearsInText("会場：アーツ前橋", "アーツ前橋 ほか前橋市内各所"), true);
  assert.equal(venueAppearsInText("会場：アーツ前橋", "アーツ前橋ほか前橋市内各所"), true);
});

test("venueAppearsInText: 主会場が本文に無ければ不一致（ほか以降だけでは通さない）", () => {
  assert.equal(venueAppearsInText("会場：前橋文学館 前橋市内各所", "アーツ前橋 ほか前橋市内各所"), false);
  assert.equal(venueAppearsInText("どこか別の場所", "アーツ前橋"), false);
});

test("venueAppearsInText: 「他」では分割しない・短い/汎用語の先頭では通さない（過剰一致の防止）", () => {
  // 「他」区切りは廃止: 「その他」「他館」で先頭だけ切って別会場に一致させない
  assert.equal(venueAppearsInText("会場：森美術館", "森ビル他"), false);
  assert.equal(venueAppearsInText("会場：国立新美術館", "国立新美術館他"), false);
  // 先頭が3字以下は不可
  assert.equal(venueAppearsInText("会場：森ビル 六本木", "森ビル ほか都内各所"), false);
  // 汎用語の先頭は不可
  assert.equal(venueAppearsInText("東京都内の複数会場で開催", "都内 ほか各所"), false);
  assert.equal(venueAppearsInText("全国の書店で開催", "全国 ほか各所"), false);
  assert.equal(venueAppearsInText("東京都 全域", "東京都 ほか"), false);
  assert.equal(venueAppearsInText("その後別会場へ", "その他 ほか"), false);
  assert.equal(venueAppearsInText("東京都内で開催", "東京都内 ほか各所"), false);
  // 正しい形は引き続き通る
  assert.equal(venueAppearsInText("会場：国立新美術館", "国立新美術館 ほか"), true);
});
