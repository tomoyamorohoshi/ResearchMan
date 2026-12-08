import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ADMIN_COOKIE,
  adminCookieValue,
  isAdminRequest,
  failureDelayMs,
  isSameSiteRequest,
  trashedIdsOf,
  buildAdminSetCookie,
} from "./adminAuth";
import { gateCookieValue, GATE_COOKIE } from "./siteGate";

const PASS = "admin-pass-phrase-xyz";
const TOKEN = "sync-token-abc";

test("正しい管理者Cookieなら cookie として認証される", async () => {
  const v = await adminCookieValue(PASS);
  const r = await isAdminRequest({ cookieHeader: `a=b; ${ADMIN_COOKIE}=${v}`, passphrase: PASS, syncToken: TOKEN });
  assert.equal(r, "cookie");
});

test("Cookieなし・不正値・合言葉違いは null", async () => {
  assert.equal(await isAdminRequest({ passphrase: PASS, syncToken: TOKEN }), null);
  assert.equal(await isAdminRequest({ cookieHeader: `${ADMIN_COOKIE}=deadbeef`, passphrase: PASS }), null);
  const other = await adminCookieValue("other-pass");
  assert.equal(await isAdminRequest({ cookieHeader: `${ADMIN_COOKIE}=${other}`, passphrase: PASS }), null);
});

test("合言葉が未設定なら Cookie は絶対に通らない（空鍵で偽造できない）", async () => {
  const forged = await adminCookieValue("");
  assert.equal(await isAdminRequest({ cookieHeader: `${ADMIN_COOKIE}=${forged}`, passphrase: "" }), null);
  assert.equal(await isAdminRequest({ cookieHeader: `${ADMIN_COOKIE}=${forged}`, passphrase: undefined }), null);
});

test("サイトゲートのCookie値は管理者Cookieとして通らない", async () => {
  const g = await gateCookieValue(PASS);
  assert.notEqual(g, await adminCookieValue(PASS));
  assert.equal(await isAdminRequest({ cookieHeader: `${ADMIN_COOKIE}=${g}`, passphrase: PASS }), null);
  assert.equal(await isAdminRequest({ cookieHeader: `${GATE_COOKIE}=${g}`, passphrase: PASS }), null);
});

test("Bearer FAVORITES_SYNC_TOKEN は bearer として認証、違う値・トークン未設定は null", async () => {
  assert.equal(await isAdminRequest({ authorization: `Bearer ${TOKEN}`, syncToken: TOKEN }), "bearer");
  assert.equal(await isAdminRequest({ authorization: "Bearer nope", syncToken: TOKEN }), null);
  assert.equal(await isAdminRequest({ authorization: "Bearer ", syncToken: "" }), null);
  assert.equal(await isAdminRequest({ authorization: `Bearer ${TOKEN}`, syncToken: undefined }), null);
});

test("失敗遅延は回数で増え、上限で頭打ち", () => {
  assert.ok(failureDelayMs(1) >= 1000);
  assert.ok(failureDelayMs(3) > failureDelayMs(1));
  assert.equal(failureDelayMs(50), failureDelayMs(20));
  assert.ok(failureDelayMs(50) <= 3000);
});

test("trashedIdsOf は fav:true のidだけ返す（tombstoneは除く）", () => {
  const ids = trashedIdsOf({ version: 1, items: { a: { fav: true, ts: 1 }, b: { fav: false, ts: 2 }, c: { fav: true, ts: 3 } } });
  assert.deepEqual(ids.sort(), ["a", "c"]);
  assert.deepEqual(trashedIdsOf({ version: 1, items: {} }), []);
});

test("Set-Cookie 属性は HttpOnly/Secure/SameSite=Lax/約400日", () => {
  const c = buildAdminSetCookie("v");
  assert.equal(c.name, ADMIN_COOKIE);
  assert.equal(c.options.httpOnly, true);
  assert.equal(c.options.secure, true);
  assert.equal(c.options.sameSite, "lax");
  assert.equal(c.options.maxAge, 400 * 24 * 60 * 60);
  assert.equal(c.options.path, "/");
});

test("isSameSiteRequest: 同一サイトのみ許可し、他サイトOriginは拒否", () => {
  assert.equal(isSameSiteRequest({ origin: null, secFetchSite: null, host: "a.example" }), true); // 非ブラウザ
  assert.equal(isSameSiteRequest({ origin: "https://a.example", secFetchSite: "same-origin", host: "a.example" }), true);
  assert.equal(isSameSiteRequest({ origin: null, secFetchSite: "none", host: "a.example" }), true);
  assert.equal(isSameSiteRequest({ origin: "https://a.example", secFetchSite: null, host: "a.example" }), true);
  assert.equal(isSameSiteRequest({ origin: "https://evil.example", secFetchSite: "cross-site", host: "a.example" }), false);
  assert.equal(isSameSiteRequest({ origin: "https://evil.example", secFetchSite: null, host: "a.example" }), false);
  assert.equal(isSameSiteRequest({ origin: null, secFetchSite: "same-site", host: "a.example" }), false);
  assert.equal(isSameSiteRequest({ origin: "null", secFetchSite: null, host: "a.example" }), false);
});

test("failureDelayMs: 上限は3秒", () => {
  assert.equal(failureDelayMs(20), 3000);
});

test("isAdminFromCookieJar: 正しい管理者Cookieだけ true（/admin のサーバ側出し分け用）", async () => {
  const { isAdminFromCookieJar } = await import("./adminAuth");
  const v = await adminCookieValue(PASS);
  const jar = (val?: string) => ({ get: (n: string) => (n === ADMIN_COOKIE && val !== undefined ? { value: val } : undefined) });
  assert.equal(await isAdminFromCookieJar(jar(v), PASS), true);
  assert.equal(await isAdminFromCookieJar(jar(), PASS), false);
  assert.equal(await isAdminFromCookieJar(jar("forged"), PASS), false);
  assert.equal(await isAdminFromCookieJar(jar(v), undefined), false);
});
