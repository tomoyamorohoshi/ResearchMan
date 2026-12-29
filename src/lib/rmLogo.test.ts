import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isExemptPath } from "./siteGate";

const TOP_PAGES = ["page", "technology/page", "exhibition/page", "visit/page", "ideas/page"];
const BACK_PAGES = [
  "technology/[slug]/page", "exhibition/[slug]/page", "awards/[org]/page", "awards/[org]/[slug]/page", "cases/[slug]/page",
];
const read = (f: string) => fs.readFileSync(f, "utf8");

test("ヘッダー左上は全ページでロゴ（RmLogo）を使う", () => {
  for (const p of TOP_PAGES) assert.match(read(`src/app/${p}.tsx`), /<SiteHeader\b/, p);
  assert.match(read("src/components/SiteHeader.tsx"), /<RmLogo\b/);
  for (const p of BACK_PAGES) assert.match(read(`src/app/${p}.tsx`), /<RmLogo \/>/, p);
  for (const p of [...TOP_PAGES, ...BACK_PAGES]) {
    assert.doesNotMatch(read(`src/app/${p}.tsx`), /^\s*ResearchMan\s*$|>ResearchMan<\/h1>/m, p);
  }
});

test("大分類ページの小さな文字と右側の説明文は無い", () => {
  const texts = [
    "Creative Case Archive", "Technology Archive", "Exhibition Archive", "Visit Plan", "Idea Seeds Archive",
    "Research / Prototype / Tool", "Ongoing / Upcoming", "Case Study × Technology",
  ];
  for (const f of [...TOP_PAGES.map((p) => `src/app/${p}.tsx`), "src/components/SiteHeader.tsx"]) {
    for (const t of texts) {
      const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.doesNotMatch(read(f), new RegExp(`>\\s*${escaped}\\s*<`), `${f}: ${t}`);
    }
  }
});

test("ロゴとアイコンの素材が置かれている", () => {
  assert.match(read("src/components/RmLogo.tsx"), /\/rm-logo-header\.svg/);
  assert.match(read("public/rm-logo-header.svg"), /aria-label="ResearchMan"/);
  assert.match(read("public/rm-logo.svg"), /aria-label="ResearchMan"/);
  for (const f of ["src/app/favicon.ico", "src/app/icon.svg", "src/app/apple-icon.png"]) assert.ok(fs.existsSync(f), f);
  assert.ok(!fs.existsSync("src/app/apple-icon.svg"));
});

test("タブは輪郭の文字で、読み上げ名と現在地を持つ", async () => {
  const src = read("src/components/TopTabs.tsx");
  assert.match(src, /aria-label=\{t\.label\}/);
  assert.match(src, /aria-hidden/);
  assert.match(src, /aria-current=/);
  assert.match(src, /fill="currentColor"/);
  const { TAB_OUTLINES } = await import("../components/tabOutlines");
  assert.deepEqual(Object.keys(TAB_OUTLINES), ["cases", "tech", "exhibition", "visit", "ideas"]);
  for (const o of Object.values(TAB_OUTLINES)) {
    for (const w of ["350", "400", "600"] as const) assert.ok(o[w].width > 0 && o[w].d.startsWith("M"));
  }
});

test("Bahnschrift のフォントは配信も font-family 参照もしない", () => {
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  const files = [...walk("src"), ...walk("public")].filter((f) => !/\.test\.ts$/.test(f));
  assert.ok(!files.some((f) => /bahnschrift.*\.(ttf|otf|woff2?)$/i.test(f)));
  for (const f of files.filter((f) => /\.(tsx?|css|svg)$/.test(f))) {
    assert.doesNotMatch(read(f), /font-family[^;\n]*bahnschrift|fontFamily[^,\n]*bahnschrift|@font-face[^}]*bahnschrift/i, f);
  }
});

test("絞り込み欄に縦の区切り線は無い", () => {
  for (const c of ["GalleryClient", "TechGalleryClient", "ExhibitionGalleryClient"]) {
    assert.doesNotMatch(read(`src/components/${c}.tsx`), />\|<\/span>/, c);
  }
});

test("apple-touch-icon は合言葉ゲートの対象外", () => {
  assert.equal(isExemptPath("/apple-icon.png"), true);
});
