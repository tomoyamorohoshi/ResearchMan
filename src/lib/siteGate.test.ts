import { test } from "node:test";
import assert from "node:assert/strict";
import { decideGate, gateCookieValue, GATE_COOKIE, safeNextPath, passphraseMatches, isExemptPath } from "./siteGate";

const PASS = "test-pass-phrase-word-12";
const TOKEN = "sync-token-xyz";
const base = { method: "GET", gate: "on", passphrase: PASS, syncToken: TOKEN, nodeEnv: "production" };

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

test("開発環境で合言葉未設定ならゲート無効、設定済みなら有効（gate=on のとき）", async () => {
  assert.deepEqual(await decideGate({ pathname: "/api/favorites", method: "POST", gate: "on", nodeEnv: "development" }), { action: "allow", reason: "dev" });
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

// ── 署名付き画像URL ──
import { signImageUrlWithToken } from "../../scripts/lib/image-sign.mjs";

const NOW = 1_800_000_000;
function signedSearch(path: string, ttl = 3600, token = TOKEN, now = NOW) {
  const u = new URL(signImageUrlWithToken(`https://x.test${path}`, token, { nowSec: now, ttlSec: ttl }));
  return u.search;
}
const img = (pathname: string, search: string) => decideGate({ ...base, pathname, search, nowSec: NOW });

test("署名付き /thumbnails* は cookie なしで許可（3プレフィックス）", async () => {
  for (const p of ["/thumbnails/a.jpg", "/thumbnails/tech/a.jpg", "/thumbnails-sm/a.webp", "/thumbnails-graph/a.jpg"]) {
    assert.deepEqual(await img(p, signedSearch(p)), { action: "allow", reason: "signed-image" }, p);
  }
});

test("署名付きURL: 期限切れ・7日超先・exp/sig欠落は拒否", async () => {
  const p = "/thumbnails/a.jpg";
  assert.equal((await img(p, signedSearch(p, -10))).action, "deny"); // 期限切れ
  assert.equal((await decideGate({ ...base, pathname: p, search: signedSearch(p), nowSec: NOW + 7200 })).action, "deny");
  const far = new URLSearchParams(signedSearch(p));
  const exp = NOW + 8 * 24 * 3600;
  far.set("exp", String(exp));
  assert.equal((await img(p, `?${far}`)).action, "deny"); // expを延ばしただけ（署名不一致）
  assert.equal((await img(p, "")).action, "deny");
  assert.equal((await img(p, `?exp=${NOW + 100}`)).action, "deny");
});

test("署名付きURL: 別パスへの流用・改ざん・別鍵・非画像パス・POSTは拒否", async () => {
  const s = signedSearch("/thumbnails/a.jpg");
  assert.equal((await img("/thumbnails/b.jpg", s)).action, "deny"); // 別パス
  assert.equal((await img("/thumbnails/a.jpg", s.replace(/sig=./, "sig=0"))).action, "deny"); // 改ざん
  assert.equal((await img("/thumbnails/a.jpg", signedSearch("/thumbnails/a.jpg", 3600, "other-key"))).action, "deny");
  assert.equal((await img("/cases/a", signedSearch("/cases/a"))).action, "redirect"); // 非画像は署名しても通らない
  assert.equal((await decideGate({ ...base, method: "POST", pathname: "/thumbnails/a.jpg", search: s, nowSec: NOW })).action, "deny");
  assert.equal((await decideGate({ ...base, syncToken: "", pathname: "/thumbnails/a.jpg", search: s, nowSec: NOW })).action, "deny");
});

// ── env合言葉のtrim / 遷移判定 ──
test("env の合言葉に末尾改行があっても cookie が一致する", async () => {
  const v = await gateCookieValue(PASS);
  const d = await decideGate({ ...base, passphrase: `${PASS}\n`, pathname: "/api/trash", cookieHeader: `${GATE_COOKIE}=${v}` });
  assert.deepEqual(d, { action: "allow", reason: "cookie" });
  assert.equal(await gateCookieValue(`${PASS}\r\n`), v);
  assert.equal(await passphraseMatches(PASS, ` ${PASS}\n`), true);
});

test("拡張子付きでも、ページ遷移（Sec-Fetch-Mode=navigate / Accept text/html）は /unlock へ", async () => {
  const nav = await decideGate({ ...base, pathname: "/cases/foo.bar", secFetchMode: "navigate" });
  assert.equal(nav.action, "redirect");
  const html = await decideGate({ ...base, pathname: "/a.b", accept: "text/html,application/xhtml+xml,*/*;q=0.8" });
  assert.equal(html.action, "redirect");
});

test("画像・JSON取得（<img>・fetch）は拡張子なしでも 401", async () => {
  assert.equal((await decideGate({ ...base, pathname: "/thumbnails/a", accept: "image/avif,image/webp,*/*", secFetchMode: "no-cors" })).action, "deny");
  assert.equal((await decideGate({ ...base, pathname: "/cases/foo", accept: "application/json", secFetchMode: "cors" })).action, "deny");
});

// ── SITE_GATE オプトイン（既定はゲート無し） ──
test("SITE_GATE が on 以外（未設定・空・off・他の値）なら全リクエスト allow（gate-off）", async () => {
  for (const gate of [undefined, null, "", "off", "1", "true", "ON "]) {
    for (const [method, pathname] of [["GET", "/"], ["POST", "/api/favorites"], ["GET", "/thumbnails/a.jpg"], ["GET", "/cases/foo"]] as const) {
      const d = await decideGate({ ...base, gate, passphrase: "", method, pathname });
      assert.deepEqual(d, { action: "allow", reason: "gate-off" }, `${String(gate)} ${method} ${pathname}`);
    }
  }
  // 合言葉が設定されていても gate が on でなければ通る
  assert.deepEqual(await decideGate({ ...base, gate: undefined, pathname: "/api/trash", method: "POST" }), { action: "allow", reason: "gate-off" });
});

test("SITE_GATE=on のとき従来どおり（未設定の合言葉は fail closed、cookie/Bearer/署名は有効）", async () => {
  const b = { ...base, gate: "on", passphrase: "" };
  assert.equal((await decideGate({ ...b, pathname: "/api/favorites", method: "POST" })).action, "deny");
  assert.equal((await decideGate({ ...b, pathname: "/" })).action, "redirect");
  assert.deepEqual(await decideGate({ ...base, pathname: "/api/favorites", authorization: `Bearer ${TOKEN}` }), { action: "allow", reason: "bearer" });
  assert.equal((await decideGate({ ...base, gate: " on\n", pathname: "/" })).action, "redirect"); // 前後空白は無視
});

test("gate-off で /unlock に来たら next（safeNextPath）か / へリダイレクト", async () => {
  const off = { ...base, gate: undefined };
  assert.deepEqual(await decideGate({ ...off, pathname: "/unlock" }), { action: "redirect", to: "/" });
  assert.deepEqual(await decideGate({ ...off, pathname: "/unlock", search: "?next=%2Fcases%2Ffoo%3Fa%3D1" }), { action: "redirect", to: "/cases/foo?a=1" });
  assert.deepEqual(await decideGate({ ...off, pathname: "/unlock", search: "?next=https%3A%2F%2Fevil.com" }), { action: "redirect", to: "/" });
  assert.deepEqual(await decideGate({ ...off, pathname: "/unlock", search: "?error=1&next=%2F%2Fevil.com" }), { action: "redirect", to: "/" });
  // gate on の /unlock は従来どおり表示（allow）
  assert.deepEqual(await decideGate({ ...base, pathname: "/unlock" }), { action: "allow", reason: "exempt" });
});
