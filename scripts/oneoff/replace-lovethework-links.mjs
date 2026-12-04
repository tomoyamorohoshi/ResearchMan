/**
 * lovethework.com / canneslions.com 由来のURL・言及を cases.json から除去する一回限りの置換。
 * 事例 id をキーにした scripts/oneoff/lovethework-replacements.json を読んで適用する（再実行しても結果は同じ＝冪等）。
 *   links:   { <id>: { link, kind } }   kind = brand|agency|press|trade（none は置換先なし）
 *   texts:   { <id>: { <field>: [[old,new], ...] } }  言及を取り除く文字列置換
 *   awards:  { <id>: { award, awardEntries? } }  参照リスト(reasonwhy PDF)に合わせた受賞レベル修正。値で上書き（冪等・level_mismatches.csv 参照）
 * relatedWorks の blocked URL は置換先が無ければ url フィールドだけ削除（title は残す）。
 * ログ: ResearchMan_archive/cannes2026/link_replacements.csv（id,old,new,kind。既存行は残して追記）
 * 使い方: node scripts/oneoff/replace-lovethework-links.mjs [--dry-run]
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { isBlockedLinkHost } from "../lib/norm-link.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "../..");
const CASES = path.join(ROOT, "data/cases.json");
const MAP = path.join(__dirname, "lovethework-replacements.json");
const CSV = path.resolve(ROOT, "../ResearchMan_archive/cannes2026/link_replacements.csv");
const MENTION = /lovethework|canneslions/i;

const csvCell = (s) => (/[",\n]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : String(s));
function readCsv() {
  if (!fs.existsSync(CSV)) return [];
  return fs.readFileSync(CSV, "utf8").split(/\r?\n/).slice(1).filter(Boolean).map((l) => {
    const cells = []; let cur = "", q = false;
    for (let i = 0; i < l.length; i++) {
      const ch = l[i];
      if (q) { if (ch === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
      else if (ch === '"') q = true; else if (ch === ",") { cells.push(cur); cur = ""; } else cur += ch;
    }
    cells.push(cur); return cells;
  });
}

export function applyReplacements(cases, map) {
  const rows = [];
  const unresolved = [];
  for (const c of cases) {
    if (c.link && isBlockedLinkHost(c.link)) {
      const r = map.links?.[c.id];
      if (r?.link && !isBlockedLinkHost(r.link)) { rows.push([c.id, c.link, r.link, r.kind]); c.link = r.link; }
      else unresolved.push(c.id);
    }
    (c.relatedWorks || []).forEach((w, i) => {
      if (w?.url && isBlockedLinkHost(w.url)) {
        const r = map.related?.[c.id]?.[w.url];
        if (r?.link && !isBlockedLinkHost(r.link)) { rows.push([`${c.id}#related${i}`, w.url, r.link, r.kind]); w.url = r.link; }
        else { rows.push([`${c.id}#related${i}`, w.url, "", "none"]); delete w.url; }
      }
    });
    const aw = map.awards?.[c.id];
    if (aw) { c.award = aw.award; if (aw.awardEntries) c.awardEntries = aw.awardEntries; }
    for (const [field, pairs] of Object.entries(map.texts?.[c.id] || {})) {
      if (typeof c[field] !== "string") continue;
      for (const [a, b] of pairs) c[field] = c[field].split(a).join(b);
    }
  }
  return { rows, unresolved };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dry = process.argv.includes("--dry-run");
  const cases = JSON.parse(fs.readFileSync(CASES, "utf8"));
  const map = JSON.parse(fs.readFileSync(MAP, "utf8"));
  const { rows, unresolved } = applyReplacements(cases, map);
  const left = cases.filter((c) => MENTION.test(JSON.stringify({ ...c, link: undefined })) || (c.link && MENTION.test(c.link))).map((c) => c.id);
  console.log(`置換 ${rows.length} 件 / link 未解決 ${unresolved.length} 件 / 言及が残る事例 ${left.length} 件`);
  if (unresolved.length) console.log("未解決:", unresolved.join(", "));
  if (left.length) console.log("言及残り:", left.join(", "));
  if (!dry) {
    fs.writeFileSync(CASES, JSON.stringify(cases, null, 2) + "\n");
    const keep = readCsv(); const seen = new Set(keep.map((r) => r[0] + "\u0000" + r[1]));
    for (const r of rows) if (!seen.has(r[0] + "\u0000" + r[1])) keep.push(r);
    fs.mkdirSync(path.dirname(CSV), { recursive: true });
    fs.writeFileSync(CSV, ["id,old,new,kind", ...keep.map((r) => r.map(csvCell).join(","))].join("\n") + "\n");
  }
}
