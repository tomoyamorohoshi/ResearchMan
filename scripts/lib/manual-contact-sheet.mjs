// --manual モードの「旧 vs 新」コンタクトシートを HTML に出力する。
// YouTube 画像はディスクに保存しない方針なので、YouTube タイルは i.ytimg.com をホットリンクし、保存済みの画像だけローカルの file URL で参照する。
// item: { id, kind, status: "done"|"needs_manual", oldSrc?, newSrc?, channel?, sourceUrl?, manualOfficial?, needsHumanReview?, reason? }
import fs from "fs/promises";
import path from "path";

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** 出典表示: YouTube=チャンネル名 / ページ=ホスト。公式判定を上書きした場合は印を付ける。 */
export function sourceLabel(it) {
  let src = it.kind === "youtube" ? (it.channel || "") : (it.sourceHost || (() => { try { return new URL(it.sourceUrl).hostname.replace(/^www\./, ""); } catch { return ""; } })());
  if (it.manualOfficial) src = (src ? src + " " : "") + "[manualOfficial]";
  return src;
}

function card(it) {
  const done = it.status === "done";
  const img = (src, alt) => (src ? `<img src="${esc(src)}" alt="${esc(alt)}" loading="lazy">` : `<div class="none">no image</div>`);
  return `<div class="card${it.needsHumanReview ? " review" : ""}">
<div class="hd"><b>${esc(it.id)}</b>${it.needsHumanReview ? ' <span class="tag">REVIEW</span>' : ""}</div>
<div class="pair"><figure>${img(it.oldSrc, "old")}<figcaption>OLD</figcaption></figure><figure>${img(done ? it.newSrc : null, "new")}<figcaption class="${done ? "ok" : "ng"}">${done ? `NEW (${esc(it.kind || "?")})` : "FAILED (old kept)"}</figcaption></figure></div>
<div class="src${it.manualOfficial ? " mo" : ""}">${esc(sourceLabel(it))}</div>
${it.reason ? `<div class="why">${esc(it.reason)}</div>` : ""}
</div>`;
}

/** @returns {Promise<string>} 出力した HTML のパス（<outDir>/contact_manual.html） */
export async function buildContactSheetHtml(items, outDir) {
  const file = path.join(outDir, "contact_manual.html");
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>manual contact sheet</title>
<style>body{background:#111;color:#fff;font:13px Arial,sans-serif;margin:8px}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.card{background:#1a1a1a;padding:6px;border:2px solid #222}.card.review{border-color:#d00}.tag{background:#d00;color:#fff;padding:1px 6px;font-size:12px;font-weight:bold}
.pair{display:flex;gap:6px}figure{margin:0;flex:1}img,.none{width:100%;aspect-ratio:3/2;object-fit:cover;background:#444;display:block}.none{display:flex;align-items:center;justify-content:center;color:#999}
figcaption{font-size:11px;color:#aaa}.ok{color:#7f7}.ng{color:#f77}.src{color:#9cf;margin-top:4px;font-size:12px}.src.mo{color:#fc3}.why{color:#f99;font-size:11px;margin-top:2px}</style></head>
<body><div class="grid">
${items.map(card).join("\n")}
</div></body></html>
`;
  await fs.writeFile(file, html);
  return file;
}
