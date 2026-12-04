import { test } from "node:test";
import assert from "node:assert/strict";
import { isBlockedLinkHost } from "./norm-link.mjs";

test("isBlockedLinkHost: Cannes公式サイトはサブドメイン含めてブロック", () => {
  assert.equal(isBlockedLinkHost("https://www.lovethework.com/en-gb/work/x"), true);
  assert.equal(isBlockedLinkHost("https://lovethework.com/"), true);
  assert.equal(isBlockedLinkHost("https://www.canneslions.com/news/a"), true);
  assert.equal(isBlockedLinkHost("HTTPS://Awards.CannesLions.com/x"), true);
});

test("isBlockedLinkHost: 他サイト・不正URLはブロックしない", () => {
  assert.equal(isBlockedLinkHost("https://www.campaignlive.com/article/x"), false);
  assert.equal(isBlockedLinkHost("https://notlovethework.com/"), false);
  assert.equal(isBlockedLinkHost("https://example.com/?u=lovethework.com"), false);
  assert.equal(isBlockedLinkHost(""), false);
  assert.equal(isBlockedLinkHost("not a url"), false);
});

test("isBlockedLinkHost: 末尾ドットのFQDNもブロック", () => {
  assert.equal(isBlockedLinkHost("https://lovethework.com./x"), true);
  assert.equal(isBlockedLinkHost("https://www.canneslions.com../x"), true);
});

test("isBlockedLinkHost: lovethework.com.evil.io は別ドメインなのでブロックしない（クラッシュもしない）", () => {
  assert.equal(isBlockedLinkHost("https://lovethework.com.evil.io/x"), false);
  assert.equal(isBlockedLinkHost("https://evil.io./x"), false);
});
