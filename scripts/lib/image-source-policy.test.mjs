import test from "node:test";
import assert from "node:assert/strict";
import {
  BLOCKED_HOSTS, UNCONFIRMED_HOSTS, isBlockedHost, isUnconfirmedHost, isImageUseForbidden, isFetchForbidden,
  isOfficialSource, classifySource, nameTokens, youtubeHotlinkUrl, isYouTubeHotlink, hostOf,
} from "./image-source-policy.mjs";

const NO_OV = { overrides: { byCase: {}, byName: {} } };
const milk = { id: "lick-to-review-2026", client: "Milk-Bone", agency: "Leo Toronto" };

test("BLOCKED: 規約/robotsで禁止のホストとサブドメインを検出", () => {
  for (const u of [
    "https://www.lovethework.com/en-gb/work/x", "https://www.canneslions.com/a", "https://www.adsoftheworld.com/campaigns/x",
    "https://clios.com/x", "https://musebyclios.com/y", "https://cdn.adsoftheworld.com/i.jpg",
  ]) {
    assert.equal(isBlockedHost(u), true, u);
    assert.equal(isFetchForbidden(u), true, u);
  }
  assert.equal(isBlockedHost("https://notadsoftheworld.com/x"), false); // 接尾一致の誤爆なし
  assert.ok(BLOCKED_HOSTS.length >= 6);
});

test("UNCONFIRMED: 未確認媒体は使用禁止だが fetch禁止(BLOCKED)ではない", () => {
  for (const h of ["lbbonline.com", "adweek.com", "behance.net", "dandad.org", "vimeo.com", "campaignasia.com"]) {
    assert.equal(isUnconfirmedHost(`https://www.${h}/x`), true, h);
    assert.equal(isImageUseForbidden(`https://www.${h}/x`), true);
    assert.equal(isFetchForbidden(`https://www.${h}/x`), false);
  }
  assert.ok(UNCONFIRMED_HOSTS.includes("adage.com"));
});

test("isOfficialSource: クライアントのドメインは公式", () => {
  assert.equal(isOfficialSource("https://www.milkbone.com/news/lick", milk, NO_OV), true);
  assert.equal(classifySource("https://newsroom.milkbone.com/x", milk, NO_OV).kind, "brand");
});

test("isOfficialSource: 代理店のドメインは公式（agency）", () => {
  const c = { id: "a", client: "Foo", agency: "Droga5" };
  assert.equal(classifySource("https://droga5.com/work/x", c, NO_OV).kind, "agency");
});

test("isOfficialSource: 無関係ドメイン・メディア・SNSは公式でない", () => {
  assert.equal(isOfficialSource("https://www.creapills.com/x", milk, NO_OV), false);
  assert.equal(isOfficialSource("https://www.instagram.com/p/x", { client: "Instagram" }, NO_OV), false);
  assert.equal(isOfficialSource("https://www.adsoftheworld.com/campaigns/milkbone", milk, NO_OV), false);
  assert.equal(isOfficialSource("https://i.ytimg.com/vi/aaaaaaaaaaa/hqdefault.jpg", milk, NO_OV), false);
});

test("isOfficialSource: BLOCKED は override でも許可されない", () => {
  const ov = { overrides: { byCase: { [milk.id]: ["adsoftheworld.com"] }, byName: {} } };
  assert.equal(isOfficialSource("https://adsoftheworld.com/x", milk, ov), false);
});

test("isOfficialSource: override map で個別許可できる（byCase / byName）", () => {
  const byCase = { overrides: { byCase: { [milk.id]: ["example-brand.jp"] }, byName: {} } };
  assert.equal(isOfficialSource("https://example-brand.jp/x", milk, byCase), true);
  const byName = { overrides: { byCase: {}, byName: { "Leo Toronto": ["leoburnett.ca"] } } };
  assert.equal(isOfficialSource("https://www.leoburnett.ca/x", milk, byName), true);
  assert.equal(isOfficialSource("https://leoburnett.ca/x", { id: "z", client: "Q" }, byName), false);
});

test("PR配信サイトは発行元検証済みのときだけ公式リリース扱い", () => {
  const u = "https://prtimes.jp/main/html/rd/p/000000001.000000001.html";
  assert.equal(isOfficialSource(u, milk, NO_OV), false);
  const r = classifySource(u, milk, { ...NO_OV, verifiedPressRelease: true });
  assert.deepEqual([r.ok, r.kind], [true, "press_release"]);
});

test("nameTokens: 区切り・法人格・記号を正規化", () => {
  assert.deepEqual(nameTokens("Milk-Bone"), ["milkbone"]);
  assert.ok(nameTokens("Heinz Canada").includes("heinz"));
  assert.ok(nameTokens("Dentsu Inc. / Hakuhodo").includes("hakuhodo"));
  assert.deepEqual(nameTokens(""), []);
  assert.deepEqual(nameTokens("電通"), []); // 非ASCIIのみは推定しない（override運用）
});

test("youtubeHotlinkUrl: 11桁IDのみURL化、不正IDはnull", () => {
  assert.equal(youtubeHotlinkUrl("dQw4w9WgXcQ"), "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg");
  assert.equal(youtubeHotlinkUrl("short"), null);
  assert.equal(isYouTubeHotlink("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg", "dQw4w9WgXcQ"), true);
  assert.equal(isYouTubeHotlink("/thumbnails/x.jpg", "dQw4w9WgXcQ"), false);
});

test("hostOf: 不正URL/非http はnull", () => {
  assert.equal(hostOf("https://"), null);
  assert.equal(hostOf("ftp://a.com"), null);
  assert.equal(hostOf("https://WWW.Example.com./a"), "example.com");
});
