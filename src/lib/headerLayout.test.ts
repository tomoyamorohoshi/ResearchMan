import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (f: string) => fs.readFileSync(f, "utf8");
const css = () => read("src/app/globals.css");

test("1280〜1439px はロゴを 118px に縮め、タブの左端は変えない", () => {
  const block = css().match(/@media \(min-width: 1280px\) and \(max-width: 1439\.98px\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
  assert.match(block, /--logo-h: 118px/);
  assert.match(block, /--logo-w: 233\.4px/);
  assert.doesNotMatch(block, /--tab-left/);
});

test("768〜839px はタブを小さくして 3D MAP と重ねない", () => {
  const block = css().match(/@media \(min-width: 768px\) and \(max-width: 839\.98px\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
  assert.match(block, /--tab-size: 18px/);
  assert.match(block, /--tab-gap: 16px/);
});

test("スマホの境目は Tailwind の max-md と同じ rem の条件", () => {
  assert.match(read("src/hooks/useIsPhone.ts"), /"not all and \(min-width: 48rem\)"/);
});

test("検索・絞り込み中はスマホでも件数を出し、読み込み前と失敗時は 0 cases と出さない", () => {
  const cases = read("src/components/GalleryClient.tsx");
  assert.match(cases, /!stillLoading && !hasFetchError && isPhone/);
  assert.match(cases, /className="md:hidden[^"]*">\s*\{sorted\.length\.toLocaleString\("en-US"\)\} cases/);
  const tech = read("src/components/TechGalleryClient.tsx");
  assert.match(tech, /className="md:hidden[^"]*">\s*\{sorted\.length\.toLocaleString\("en-US"\)\} items/);
});

test("3D MAP の高さと切り替え時の上端は、同じ実測値を使う", () => {
  const hook = read("src/hooks/useGraphViewTransition.ts");
  assert.match(hook, /--graph-top/);
  assert.doesNotMatch(hook, /DEFAULT_HEADER_OFFSET_PX/);
  const view = read("src/components/Graph3DView.tsx");
  assert.match(view, /h-\[calc\(100svh-var\(--graph-top,180px\)\)\]/);
  assert.doesNotMatch(view, /100vh-180px/);
});

test("技術カードの長い題は折り返す", () => {
  const src = read("src/components/TechCard.tsx");
  assert.match(src, /<h2 className="[^"]*\bbreak-words\b/);
  assert.match(src, /className="group relative flex min-w-0 flex-col bg-white"/);
});

test("768〜839px は賞の一覧が 1 行に収まる詰めにする(後ろの 768〜1023px より後で指定)", () => {
  const c = css();
  const i = c.lastIndexOf("@media (min-width: 768px) and (max-width: 839.98px)");
  assert.ok(i > c.indexOf("@media (min-width: 768px) and (max-width: 1023px)"));
  assert.match(c.slice(i), /\.sh-awards > nav \{ letter-spacing: 0; \}/);
  assert.match(c.slice(i), /column-gap: 6px/);
});

test("技術カードの型バッジは、幅が足りなければ次の行へ送る", () => {
  assert.match(read("src/components/TechCard.tsx"), /flex flex-wrap items-start justify-between mb-3/);
});
