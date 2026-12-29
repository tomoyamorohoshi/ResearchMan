import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { isExemptPath } from "./siteGate";

const HEADER_PAGES = [
  "page", "technology/page", "technology/[slug]/page", "exhibition/page", "exhibition/[slug]/page",
  "visit/page", "ideas/page", "awards/[org]/page", "awards/[org]/[slug]/page", "cases/[slug]/page",
];

test("ヘッダー左上は全ページでロゴ（RmLogo）を使う", () => {
  for (const p of HEADER_PAGES) {
    const src = fs.readFileSync(`src/app/${p}.tsx`, "utf8");
    assert.match(src, /<RmLogo \/>/, p);
    assert.doesNotMatch(src, /^\s*ResearchMan\s*$|>ResearchMan<\/h1>/m, p);
  }
});

test("ロゴとアイコンの素材が置かれている", () => {
  assert.match(fs.readFileSync("public/rm-logo.svg", "utf8"), /aria-label="ResearchMan"/);
  for (const f of ["src/app/favicon.ico", "src/app/icon.svg", "src/app/apple-icon.png"]) assert.ok(fs.existsSync(f), f);
  assert.ok(!fs.existsSync("src/app/apple-icon.svg"));
});

test("apple-touch-icon は合言葉ゲートの対象外", () => {
  assert.equal(isExemptPath("/apple-icon.png"), true);
});
