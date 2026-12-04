import { test } from "node:test";
import assert from "node:assert/strict";
import { decideGate, gateCookieValue, GATE_COOKIE, safeNextPath, passphraseMatches, isExemptPath } from "./siteGate";

const PASS = "test-pass-phrase-word-12";
const TOKEN = "sync-token-xyz";
const base = { method: "GET", passphrase: PASS, syncToken: TOKEN, nodeEnv: "production" };

test("cookieなしのページ遷移は /unlock へリダイレクト（元パス付き）", async () => {
  const d = await decideGate({ ...base, pathname: "/cases/foo", search: "?a=1" });
  assert.deepEqual(d, { action: "redirect", to: "/unlock?next=%2Fcases%2Ffoo%3Fa%3D1" });
  assert.deepEqual(await decideGate({ ...base, pathname: "/" }), { action: "redirect", to: "/unlock" });
});

test("cookieなしの書き込みAPI POST は 401（favorites/trash/idea-likes/idea-trash/want-to-go）", async () => {
  for (const p of ["favorites", "trash", "idea-likes", "idea-trash", "want-to-go"]) {
    const d = await decideGate({ ...base, method: "POST", pathname: `/api/${p}` });
    assert.equal(d.action, "deny", p);
    assert.equal((d as { status: number }).status, 401);
  }
  assert.equal((await decideGate({ ...base, pathname: "/api/favorites" })).action, "deny");
});

test("cookieなしの静的画像は 401", async () => {
  const d = await decideGate({ ...base, pathname: "/thumbnails/foo.jpg" });
  assert.equal(d.action, "deny");
});

test("正しいcookieは許可", async () => {
  const v = await gateCookieValue(PASS);
  const d = await decideGate({ ...base, method: "POST", pathname: "/api/favorites", cookieHeader: `x=1; ${GATE_COOKIE}=${v}` });
  assert.deepEqual(d, { action: "allow", reason: "cookie" });
});

test("誤ったcookie・別合言葉由来のcookieは拒否", async () => {
  const wrong = await decideGate({ ...base, pathname: "/api/trash", cookieHeader: `${GATE_COOKIE}=deadbeef` });
  assert.equal(wrong.action, "deny");
  const other = await gateCookieValue("another-passphrase");
  const d = await decideGate({ ...base, pathname: "/", cookieHeader: `${GATE_COOKIE}=${other}` });
  assert.equal(d.action, "redirect");
  assert.notEqual(await gateCookieValue(PASS), PASS);
});

test("Bearer FAVORITES_SYNC_TOKEN は許可、誤トークン・トークン未設定は拒否", async () => {
  assert.deepEqual(await decideGate({ ...base, pathname: "/api/favorites", authorization: `Bearer ${TOKEN}` }), { action: "allow", reason: "bearer" });
  assert.equal((await decideGate({ ...base, pathname: "/api/favorites", authorization: "Bearer nope" })).action, "deny");
  assert.equal((await decideGate({ ...base, syncToken: "", pathname: "/api/favorites", authorization: "Bearer " })).action, "deny");
});

test("除外パスはcookieなしで許可", async () => {
  for (const p of ["/unlock", "/api/unlock", "/api/line-webhook", "/api/exhibition-intake", "/api/data-upload", "/_next/static/chunks/a.js", "/favicon.ico", "/robots.txt"]) {
    assert.equal((await decideGate({ ...base, method: "POST", pathname: p })).action, "allow", p);
  }
  assert.equal(isExemptPath("/api/unlock/../favorites"), false);
  assert.equal(isExemptPath("/_next/image"), false);
});

test("本番で SITE_PASSPHRASE 未設定なら除外以外すべて拒否（fail closed）", async () => {
  const b = { ...base, passphrase: "" };
  assert.equal((await decideGate({ ...b, pathname: "/api/favorites", method: "POST" })).action, "deny");
  assert.equal((await decideGate({ ...b, pathname: "/" })).action, "redirect");
  assert.equal((await decideGate({ ...b, pathname: "/unlock" })).action, "allow");
  // 空cookieでもすり抜けない
  assert.equal((await decideGate({ ...b, pathname: "/", cookieHeader: `${GATE_COOKIE}=` })).action, "redirect");
});

test("開発環境で合言葉未設定ならゲート無効、設定済みなら有効", async () => {
  assert.deepEqual(await decideGate({ pathname: "/api/favorites", method: "POST", nodeEnv: "development" }), { action: "allow", reason: "dev" });
  assert.equal((await decideGate({ ...base, nodeEnv: "development", pathname: "/" })).action, "redirect");
});

test("safeNextPath: 同一オリジン相対パスのみ", () => {
  assert.equal(safeNextPath("/cases/a?b=1#x"), "/cases/a?b=1#x");
  for (const bad of ["//evil.com", "https://evil.com", "/\\evil.com", "evil", "", null, undefined, "/a\nb", "/unlock", "/api/unlock", "javascript:alert(1)"]) {
    assert.equal(safeNextPath(bad as string), "/", String(bad));
  }
});

test("passphraseMatches", async () => {
  assert.equal(await passphraseMatches(PASS, PASS), true);
  assert.equal(await passphraseMatches(PASS + "x", PASS), false);
  assert.equal(await passphraseMatches("", PASS), false);
});
