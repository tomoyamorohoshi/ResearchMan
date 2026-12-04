import { test } from "node:test";
import assert from "node:assert/strict";
import { buildMatchPrompt, verifyImageMatch } from "./match-verify.mjs";

const c = { title: "Airquity", client: "Ear Switch", agency: "HAVAS LYNX", year: "2025", overview: "x".repeat(900) };

test("プロンプトに画像パス・タイトル・クライアント・年が入り、概要は切り詰める", () => {
  const p = buildMatchPrompt(c, "C:/tmp/a.jpg");
  for (const s of ["C:/tmp/a.jpg", "Airquity", "Ear Switch", "HAVAS LYNX", "2025"]) assert.ok(p.includes(s), s);
  assert.ok(!p.includes("x".repeat(600)));
});

test("verifyImageMatch: 正常/不一致/失敗(=false+error)", async () => {
  assert.deepEqual(await verifyImageMatch(c, "a", { run: () => ({ match: true, reason: "ok" }) }), { match: true, reason: "ok" });
  assert.equal((await verifyImageMatch(c, "a", { run: () => ({ match: false, reason: "別物" }) })).match, false);
  const bad = await verifyImageMatch(c, "a", { run: () => ({ nope: 1 }) });
  assert.equal(bad.match, false); assert.ok(bad.error);
  const thrown = await verifyImageMatch(c, "a", { run: () => { throw new Error("limit"); } });
  assert.equal(thrown.match, false); assert.ok(thrown.error);
});
