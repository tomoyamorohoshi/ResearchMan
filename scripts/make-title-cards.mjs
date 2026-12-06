#!/usr/bin/env node
/**
 * make-title-cards.mjs  (PROTOTYPE)
 * 公式画像が無い事例向けの「タイトルカード」サムネを、事例テキストだけから生成する。
 * 外部画像は一切使わない。3方向(A/B/C)を試作し、比較シートを出力する。
 *
 * 使い方: node scripts/make-title-cards.mjs   (試作: 出力先は OUT_DIR 固定)
 *   本番: --ids <ids.json> [--direction A|B|C(既定C)] [--public dir] [--archive dir] [--force]  / 復元: --undo [--public dir] [--archive dir]
 *
 * サイズ: 1280x720 (サイト詳細のaspect-video) / sm=480x270 webp。
 * 注意: 一覧カードは aspect-square + object-cover で中央を切り抜くため、
 *       文字は中央 720x720 の「安全域」内に収める (SAFE_W)。
 */
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

export const W = 1280;
export const H = 720;
export const SM_W = 480;
export const SM_H = 270;
export const SAFE_W = 608; // 中央720の安全域から左右56pxの余白を引いた本文幅

/* ───────────── 純関数 ───────────── */

/** FNV-1a 32bit。同じidなら常に同じ値 */
export function hashId(id) {
  let h = 0x811c9dc5;
  const s = String(id ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 決定的PRNG (mulberry32) */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hslToRgb(h, s, l) {
  h = ((h % 360) + 360) % 360;
  s /= 100;
  l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}
export const rgbHex = ([r, g, b]) => "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
export function luminance([r, g, b]) {
  const c = [r, g, b].map((v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
export function contrast(rgb1, rgb2) {
  const a = luminance(rgb1), b = luminance(rgb2);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** idから決定的に背景色を作る。白文字とのコントラスト4.5以上になるまで明度を下げる */
export function colorFromId(id) {
  const h = hashId(id);
  const hue = h % 360;
  const sat = 55 + ((h >>> 9) % 20); // 55-74
  let l = 40;
  let rgb = hslToRgb(hue, sat, l);
  while (contrast(rgb, [255, 255, 255]) < 4.5 && l > 12) {
    l -= 1;
    rgb = hslToRgb(hue, sat, l);
  }
  return { hue, sat, l, rgb, hex: rgbHex(rgb) };
}

/** 文字種ごとのおおよその字幅(em)。フォントを持たないNodeでの概算用 */
export function charWidth(ch, bold = true) {
  const cp = ch.codePointAt(0);
  const k = bold ? 1.04 : 1;
  if (cp === 0x200b || (cp >= 0x300 && cp <= 0x36f) || (cp >= 0xe31 && cp <= 0xe3a && cp !== 0xe32 && cp !== 0xe33) || (cp >= 0xe47 && cp <= 0xe4e) || (cp >= 0x64b && cp <= 0x65f)) return 0; // 結合文字
  if (
    (cp >= 0x3000 && cp <= 0x9fff) || (cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0xff00 && cp <= 0xffef) ||
    (cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0xf900 && cp <= 0xfaff) || cp >= 0x20000
  ) return 1.0 * k; // CJK/かな/ハングル/全角
  if (cp >= 0xe00 && cp <= 0xe7f) return 0.56 * k; // タイ
  if (cp >= 0x600 && cp <= 0x6ff) return 0.58 * k; // アラビア
  if (ch === " ") return 0.28;
  if (/[iljI.,;:'!|]/.test(ch)) return 0.3 * k;
  if (/[mwMW@]/.test(ch)) return 0.88 * k;
  if (/[A-Z]/.test(ch)) return 0.68 * k;
  if (/[0-9]/.test(ch)) return 0.58 * k;
  if (/[a-z]/.test(ch)) return 0.56 * k;
  if (cp > 0x7f) return 0.62 * k; // アクセント付きラテン等
  return 0.5 * k;
}

export function textWidth(text, fs, bold = true) {
  let w = 0;
  for (const ch of String(text ?? "")) w += charWidth(ch, bold);
  return w * fs;
}

/** 幅maxWに収まる行へ貪欲に折り返す(空白区切り→足りなければ文字単位)。行配列を返す */
export function wrapLines(text, fs, maxW, bold = true) {
  const src = String(text ?? "").trim();
  if (!src) return [];
  const lines = [];
  let cur = "";
  const push = () => { if (cur !== "") lines.push(cur.trimEnd()); cur = ""; };
  const tokens = src.split(/(\s+)/).filter((t) => t !== "");
  for (const tok of tokens) {
    if (/^\s+$/.test(tok)) { if (cur) cur += " "; continue; }
    if (textWidth(cur + tok, fs, bold) <= maxW) { cur += tok; continue; }
    if (cur) push();
    if (textWidth(tok, fs, bold) <= maxW) { cur = tok; continue; }
    for (const ch of tok) { // 長い単語/CJK/タイは文字単位
      if (textWidth(cur + ch, fs, bold) > maxW && cur) push();
      cur += ch;
    }
  }
  push();
  return lines;
}

/**
 * 箱(maxW x maxH)に収まる最大のフォントサイズを探す。
 * 戻り: { fs, lines, lineCount, truncated }  最小でも収まらなければ truncated=true で maxLines 行に切る
 */
/** 空白区切りの語がそれ自体で幅に収まるか (語の途中改行を避ける。CJK/タイは文字単位で折れるので対象外) */
export function wordsFit(text, fs, maxW, bold = true) {
  return String(text).split(/\s+/).every((w) => /[฀-๿　-鿿가-힯＀-￯]/.test(w) || textWidth(w, fs, bold) <= maxW);
}

export function fitText(text, { maxW, maxH, maxFs, minFs, lineHeight = 1.15, maxLines = 99, bold = true, step = 2 }) {
  const t = String(text ?? "").trim();
  const base = { text: t, maxH, minFs, maxLines };
  if (!t) return { ...base, fs: minFs, lines: [], lineCount: 0, truncated: false };
  for (let fs = maxFs; fs >= minFs; fs -= step) {
    const lines = wrapLines(t, fs, maxW, bold);
    if (lines.length <= maxLines && lines.length * fs * lineHeight <= maxH && wordsFit(t, fs, maxW, bold)) {
      return { ...base, fs, lines, lineCount: lines.length, truncated: false };
    }
  }
  const lines = wrapLines(t, minFs, maxW, bold);
  const allowed = Math.max(1, Math.min(maxLines, Math.floor(maxH / (minFs * lineHeight))));
  const cut = lines.slice(0, allowed);
  if (lines.length > allowed) cut[allowed - 1] = cut[allowed - 1].replace(/.{0,1}$/, "") + "…";
  return { ...base, maxLines: allowed, fs: minFs, lines: cut, lineCount: cut.length, truncated: lines.length > allowed };
}

const AWARD_LEVELS = [
  [/grand\s*prix|グランプリ/i, "GRAND PRIX", "#ffd23f"],
  [/titanium/i, "TITANIUM", "#c9d1d9"],
  [/black\s*pencil/i, "BLACK PENCIL", "#e8e8e8"],
  [/yellow\s*pencil/i, "YELLOW PENCIL", "#ffd23f"],
  [/gold|ゴールド/i, "GOLD", "#f2b01e"],
  [/silver|シルバー/i, "SILVER", "#b8c4d0"],
  [/wood\s*pencil/i, "WOOD PENCIL", "#e0a96a"],
  [/bronze|ブロンズ/i, "BRONZE", "#e08a4a"],
  [/graphite/i, "GRAPHITE", "#9aa5b1"],
];
const CATEGORY_ACCENTS = ["#3ddc97", "#4cc9f0", "#ff6b6b", "#c77dff", "#ffb703", "#80ed99", "#ff8fab", "#74c0fc"];

const clean = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
const NO_AWARD = /^[（(]?\s*(受賞情報なし|なし|n\/a|none|-)\s*[）)]?$/i;

/** idスラッグから最低限の表示名を作る (title欠落時のフォールバック) */
export function humanizeId(id) {
  const s = clean(String(id ?? "")).replace(/-(19|20)\d{2}$/, "").replace(/[-_]+/g, " ").trim();
  return s ? s.replace(/\b[a-z]/g, (c) => c.toUpperCase()) : "";
}

/** 括弧書き（全角/半角末尾）を副題に分ける。"X（Y）" → {main:"X", sub:"Y"} */
export function splitTitle(title) {
  const t = clean(title);
  const m = t.match(/^(.+?)\s*[（(]([^（()）]+)[）)]\s*$/);
  if (m && m[1].length >= 2) return { main: m[1].trim(), sub: m[2].trim() };
  return { main: t, sub: "" };
}

/** 欠損に強い正規化。どんな入力でも描画可能なオブジェクトを返す */
export function normalizeCase(c) {
  const src = c && typeof c === "object" ? c : {};
  const id = clean(src.id) || "unknown";
  const rawClient = clean(src.client);
  const client = rawClient.replace(/\s*[（(].*?[）)]\s*$/, "").trim() || rawClient;
  const { main, sub } = splitTitle(src.title);
  let title = main || humanizeId(id) || client || "Untitled";
  const awardRaw = clean(src.award);
  const award = NO_AWARD.test(awardRaw) ? "" : awardRaw;
  let level = null;
  for (const [re, label, color] of AWARD_LEVELS) if (re.test(award)) { level = { label, color }; break; }
  const cats = Array.isArray(src.categories) ? src.categories.map(clean).filter(Boolean) : [];
  const regions = Array.isArray(src.regions) ? src.regions.map(clean).filter(Boolean) : [];
  const year = /^\d{4}$/.test(clean(String(src.year ?? ""))) ? clean(String(src.year)) : "";
  return {
    id, title, sub, client, agency: clean(src.agency).replace(/\\/g, ""),
    category: cats[0] || "", region: regions[0] || "", year, award, level,
  };
}

/** メタ行 (client · agency · year · region)。空要素は詰める */
export function metaLine(n, keys = ["client", "agency", "year", "region"]) {
  return keys.map((k) => n[k]).filter(Boolean).join("  ·  ");
}

/** B用アクセント色: 賞ランクがあればその色、無ければカテゴリ名ハッシュで固定パレットから選ぶ */
export function accentFor(n) {
  if (n.level) return n.level.color;
  const key = n.category || n.id;
  return CATEGORY_ACCENTS[hashId(key) % CATEGORY_ACCENTS.length];
}

/* ───────────── 方向ごとの描画仕様 ───────────── */

export function specA(c) {
  const n = normalizeCase(c);
  const col = colorFromId(n.id);
  const head = n.client || n.title; // クライアント欠落時は題名を大見出しに
  const clientFit = fitText(head.toUpperCase(), { maxW: SAFE_W, maxH: 300, maxFs: 124, minFs: 44, lineHeight: 1.0, maxLines: 4 });
  const titleSrc = n.client ? n.title : n.sub;
  const titleFit = fitText(titleSrc, { maxW: SAFE_W, maxH: 140, maxFs: 46, minFs: 24, lineHeight: 1.2, maxLines: 3 });
  return { dir: "A", bg: col.hex, head: { ...clientFit, text: head }, title: titleFit, meta: [n.year, n.region, n.level?.label].filter(Boolean).join("  ·  "), id: n.id };
}

export function specB(c) {
  const n = normalizeCase(c);
  const accent = accentFor(n);
  const titleFit = fitText(n.title, { maxW: SAFE_W, maxH: 340, maxFs: 100, minFs: 32, lineHeight: 1.08, maxLines: 6 });
  const subFit = fitText(n.sub, { maxW: SAFE_W, maxH: 70, maxFs: 26, minFs: 18, lineHeight: 1.35, maxLines: 2, bold: false });
  const metaItems = ["client", "agency", "year", "region"].map((k) => n[k]).filter(Boolean);
  const metaFit = fitText(metaLine(n), { maxW: SAFE_W, maxH: 64, maxFs: 20, minFs: 14, lineHeight: 1.4, maxLines: 2, bold: false });
  return { dir: "B", accent, tag: n.level?.label || n.category || "", title: titleFit, sub: subFit, meta: { ...metaFit, items: metaItems }, id: n.id };
}

const SHAPES = ["circle", "qtl", "qtr", "qbl", "qbr", "half-t", "half-b", "tri-a", "tri-b", "square", "empty", "ring"];

/** C用: idから決定的にタイル模様を作る (16x9タイル, 80px) */
export function patternFromId(id) {
  const h = hashId(id);
  const rand = rng(h);
  const hue = h % 360;
  const palette = [
    hslToRgb(hue, 62, 58), hslToRgb(hue + 28, 68, 72), hslToRgb(hue + 180, 48, 46),
  ].map(rgbHex);
  const bg = rgbHex(hslToRgb(hue, 40, 11));
  const cols = 16, rows = 9, tile = 80;
  const tiles = [];
  for (let r = 0; r < rows; r++) for (let q = 0; q < cols; q++) {
    tiles.push({ x: q * tile, y: r * tile, shape: SHAPES[Math.floor(rand() * SHAPES.length)], color: palette[Math.floor(rand() * palette.length)] });
  }
  return { bg, palette, tile, tiles, accent: palette[0] };
}

export function specC(c) {
  const n = normalizeCase(c);
  const pat = patternFromId(n.id);
  const titleFit = fitText(n.title, { maxW: 552, maxH: 250, maxFs: 76, minFs: 28, lineHeight: 1.1, maxLines: 5 });
  const cItems = [n.client, n.year].filter(Boolean);
  const metaFit = fitText(cItems.join("  ·  "), { maxW: 552, maxH: 56, maxFs: 20, minFs: 14, lineHeight: 1.4, maxLines: 2, bold: false });
  return { dir: "C", pat, title: titleFit, meta: { ...metaFit, items: cItems }, id: n.id };
}

export const SPEC_FNS = { A: specA, B: specB, C: specC };

/* ───────────── 実行部 (描画) ───────────── */

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const OUT_DIR = "C:/Users/tomoy/Projects/ClaudeApps/ResearchMan_archive/thumbnails/titlecards_proto";
const CASES_JSON = path.join(HERE, "..", "data", "cases.json");
const PW = "file:///C:/Users/tomoy/Projects/ClaudeApps/ResearchMan/node_modules/playwright/index.mjs";

export const SAMPLE_IDS = [
  "longlegs-birthday-murders", "scratch-n-sniff-2008", "din-magazine-in-all-forms", "cosmic-true-heart-2026",
  "krungsri-auto-come-back", "saylists-warner-music-apple", "sell-your-car-2010",
  "lenalidomid-e-picture-the-days-ahead-patient-booklet", "se-al-ticas-del-autocuidado-volvo-trucks-chile-2026",
];
// 非ラテン・極端長・欠損のストレステスト用 (合成データ)
export const STRESS_CASES = [
  { id: "stress-thai", title: "ความรักไม่มีวันหมดอายุ แคมเปญสร้างแรงบันดาลใจจากคนธรรมดา", client: "ธนาคารกรุงศรีอยุธยา", agency: "TBWA\\THAILAND, Bangkok", year: "2021", regions: ["アジア"], categories: ["Entertainment"], award: "Cannes Lions 2021 Gold" },
  { id: "stress-arabic", title: "حملة رمضان: كل لحظة تستحق أن تُروى", client: "شركة الاتصالات السعودية", agency: "Leo Burnett Dubai", year: "2024", regions: ["中東"], categories: ["Film"], award: "" },
  { id: "stress-korean", title: "당신의 하루를 바꾸는 작은 습관 캠페인", client: "삼성전자", agency: "Cheil Worldwide", year: "2023", regions: ["アジア"], categories: ["Brand"], award: "Cannes Lions 2023 Silver" },
  { id: "stress-chinese", title: "把世界装进一部手机里的故事", client: "中国移动", agency: "F5 Shanghai", year: "2026", regions: ["アジア"], categories: ["AI"], award: "" },
  { id: "stress-longest", title: "An Extraordinarily Long Campaign Title That Goes On and On About Many Things Including Several Subtitles, Numerous Clauses and Supercalifragilisticexpialidocious Compound Words (Special Edition for the Global Roll-out Across Forty Markets)", client: "The International Federation of Very Long Organisation Names and Associated Trade Bodies", agency: "Wieden+Kennedy Amsterdam Portland London Tokyo Shanghai Delhi", year: "2025", regions: ["グローバル"], categories: ["Brand Experience & Activation"], award: "Cannes Lions 2025 Grand Prix" },
  { id: "stress-missing", title: "", client: "", agency: "", year: "", regions: [], categories: [], award: "（受賞情報なし）" },
];


// ───────── 本番モード: サイトの実サムネ位置へ書き出し(可逆) ─────────
// 旧ファイルは rehost-thumbnails.archiveOld と同じ規則で <archive>/{thumbnails,thumbnails-sm,thumbnails-graph}/ へ退避し、
// <archive>/titlecards/manifest.json に記録。--undo で復元。同じ id の再実行は自分の出力を再退避しない(冪等)。
const DERIV_DIRS = ["thumbnails", "thumbnails-sm", "thumbnails-graph"];
export const DEFAULT_ARCHIVE = "C:/Users/tomoy/Projects/ClaudeApps/ResearchMan_archive/thumbnails";
export const manifestPath = (archiveDir) => path.join(archiveDir, "titlecards", "manifest.json");
export const statePath = (archiveDir) => path.join(archiveDir, "run-state-titlecards.json");

/** JSON を読む。無ければ fallback。壊れていたら .corrupt-<ts>.bak へ退避して例外(空扱いで上書きしない)。 */
function readJson(p, fallback) {
  let txt;
  try { txt = fs.readFileSync(p, "utf8"); } catch (e) { if (e.code === "ENOENT") return fallback; throw e; }
  try { return JSON.parse(txt); } catch (e) {
    const bak = `${p}.corrupt-${Date.now()}.bak`;
    fs.copyFileSync(p, bak);
    throw new Error(`JSON parse error in ${p} (backup: ${bak}): ${e.message}`);
  }
}
/** tmp に書いてから rename(途中で落ちても元ファイルは壊れない)。 */
function writeJson(p, v) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2));
  fs.renameSync(tmp, p);
}
const rel = (base, p) => path.relative(base, p).split(path.sep).join("/");
const abs = (base, p) => (path.isAbsolute(p) ? p : path.resolve(base, p)); // 旧 manifest(絶対パス)互換
const sha256 = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

/** 旧ファイル退避。戻り値の from/to は publicDir/archiveDir 相対。衝突時は別名にして既存の退避先を壊さない。 */
function archiveExisting(id, publicDir, archiveDir) {
  const moved = [];
  for (const sub of DERIV_DIRS) {
    const dir = path.join(publicDir, sub);
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (path.parse(n).name !== id || n.includes(".tmp-")) continue;
      const from = path.join(dir, n);
      let to = path.join(archiveDir, sub, n);
      if (fs.existsSync(to)) {
        const { name, ext } = path.parse(n);
        for (let i = 1; fs.existsSync(to); i++) to = path.join(archiveDir, sub, `${name}.tc-${i}${ext}`);
      }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      fs.rmSync(from);
      moved.push({ from: rel(publicDir, from), to: rel(archiveDir, to) });
    }
  }
  return moved;
}

/**
 * ids のタイトルカードを public へ書く。renderPng(direction, case) => {png:Buffer, overflow:string[]}。
 * - id ごとに「描画→tmp書き出し→旧ファイル退避→rename→manifest/state を原子的に保存」。失敗した id は退避を戻して例外(それまでの id は記録済み)。
 * - blockedIds(他のrun-stateでdone) / YouTubeホットリンク / videoId 付きの事例は force 無しでは refused。自分が書いた id は case チェック免除。
 * - 再実行時、public の現ファイルが manifest 記録のハッシュと違えば(=自分の出力でない)上書き前に退避する。
 * 戻り値 {written, skipped, refused, warnings, manifest, state}。
 */
export async function produceTitleCards({ ids, cases, direction = "C", publicDir, archiveDir, renderPng, blockedIds = new Set(), force = false, now = () => new Date().toISOString() }) {
  const sharp = (await import("sharp")).default;
  const { SM_WIDTH, SM_WEBP_QUALITY } = await import("./lib/thumb-sm.mjs");
  const byId = new Map(cases.map((c) => [c.id, c]));
  const manifest = readJson(manifestPath(archiveDir), { version: 1, entries: {} });
  const state = readJson(statePath(archiveDir), { done: {} });
  const written = [], skipped = [], refused = [], warnings = [];
  for (const id of ids) {
    const c = byId.get(id);
    if (!c) { skipped.push(id); continue; }
    const prev = manifest.entries[id];
    if (!force) {
      let reason = null;
      if (blockedIds.has(id)) reason = "done in another run-state";
      else if (!prev && /^https?:\/\//.test(c.thumbnail || "")) reason = "youtube/remote thumbnail";
      else if (!prev && c.videoId) reason = "has videoId";
      if (reason) { refused.push({ id, reason }); continue; }
    }
    const { png, overflow } = await renderPng(direction, c);
    if (overflow?.length) warnings.push(`${direction} ${id}: ${overflow.join(",")}`);
    const out = {
      thumbnails: path.join(publicDir, "thumbnails", `${id}.jpg`),
      "thumbnails-sm": path.join(publicDir, "thumbnails-sm", `${id}.webp`),
      "thumbnails-graph": path.join(publicDir, "thumbnails-graph", `${id}.jpg`),
    };
    const outs = Object.values(out);
    const tmps = outs.map((p) => `${p}.tmp-${process.pid}${path.extname(p)}`);
    let archivedNow = [];
    let touched = false;
    try {
      for (const p of outs) fs.mkdirSync(path.dirname(p), { recursive: true });
      await sharp(png).jpeg({ quality: 90, progressive: true, mozjpeg: true }).toFile(tmps[0]);
      await sharp(png).resize({ width: SM_WIDTH }).webp({ quality: SM_WEBP_QUALITY }).toFile(tmps[1]);
      await sharp(png).resize(256, 256, { fit: "cover" }).jpeg({ quality: 60, mozjpeg: true }).toFile(tmps[2]);
      // 退避: 初回は旧ファイル全部。再実行は「自分の出力でない現ファイル」がある時だけ(ハッシュ不一致)。
      const mine = prev?.hashes;
      touched = true;
      if (!prev) archivedNow = archiveExisting(id, publicDir, archiveDir);
      else if (mine && outs.some((p) => fs.existsSync(p) && mine[rel(publicDir, p)] !== sha256(p))) {
        archivedNow = archiveExisting(id, publicDir, archiveDir);
      }
      outs.forEach((p, i) => fs.renameSync(tmps[i], p));
    } catch (e) {
      for (const t of tmps) fs.rmSync(t, { force: true });
      if (touched) {
        if (!prev) for (const p of outs) fs.rmSync(p, { force: true });
        for (const { from, to } of archivedNow) {
          fs.mkdirSync(path.dirname(abs(publicDir, from)), { recursive: true });
          fs.copyFileSync(abs(archiveDir, to), abs(publicDir, from));
        }
      }
      throw e;
    }
    const files = outs.map((p) => rel(publicDir, p));
    const hashes = Object.fromEntries(outs.map((p) => [rel(publicDir, p), sha256(p)]));
    manifest.entries[id] = { id, direction, files, hashes, archived: [...(prev ? prev.archived : []), ...archivedNow], at: now() };
    state.done[id] = { kind: "titlecard", direction, thumbnail: `/thumbnails/${id}.jpg` };
    writeJson(manifestPath(archiveDir), manifest);
    writeJson(statePath(archiveDir), state);
    written.push(id);
  }
  return { written, skipped, refused, warnings, manifest, state };
}

/** manifest から復元: 書いたファイルを消し、退避した旧ファイルを元の場所へ戻す。run-state-titlecards.json の done からも除く。 */
export async function undoTitleCards({ publicDir, archiveDir }) {
  const manifest = readJson(manifestPath(archiveDir), { version: 1, entries: {} });
  const state = readJson(statePath(archiveDir), null);
  let restored = 0, removed = 0;
  for (const e of Object.values(manifest.entries)) {
    for (const f of e.files) { const p = abs(publicDir, f); if (fs.existsSync(p)) { fs.rmSync(p); removed++; } }
    for (const { from, to } of e.archived) {
      const src = abs(archiveDir, to), dst = abs(publicDir, from);
      fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); restored++;
    }
    if (state?.done) delete state.done[e.id];
  }
  manifest.entries = {};
  manifest.undoneAt = new Date().toISOString();
  writeJson(manifestPath(archiveDir), manifest);
  if (state) writeJson(statePath(archiveDir), state);
  return { restored, removed };
}

/** 一覧と同じ中央正方形(720px)に切り出した確認シートを作る(1シート<=perSheet枚)。 */
export async function makeReviewSheets({ ids, publicDir, outDir, direction, page, perSheet = 39, cols = 6, tile = 400 }) {
  const sharp = (await import("sharp")).default;
  fs.mkdirSync(outDir, { recursive: true });
  const files = [];
  for (let s = 0; s * perSheet < ids.length; s++) {
    const chunk = ids.slice(s * perSheet, (s + 1) * perSheet);
    const cells = [];
    for (const id of chunk) {
      const buf = await sharp(path.join(publicDir, "thumbnails", `${id}.jpg`)).extract({ left: 280, top: 0, width: 720, height: 720 }).resize(tile, tile).jpeg({ quality: 88 }).toBuffer();
      cells.push(`<figure><img src="data:image/jpeg;base64,${buf.toString("base64")}"><figcaption>${esc(id)}</figcaption></figure>`);
    }
    const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#eeece7;font:12px Consolas,monospace;width:${cols * (tile + 12) + 12}px}
h1{margin:0;padding:10px 12px;font:700 22px Arial}.g{display:grid;grid-template-columns:repeat(${cols},${tile}px);gap:12px;padding:12px}
figure{margin:0}img{display:block;width:${tile}px;height:${tile}px}figcaption{padding:3px 0;color:#111;overflow-wrap:anywhere}</style>
<h1>${direction} title cards ${s + 1} / ${Math.ceil(ids.length / perSheet)} (center square, as the grid shows) &mdash; ${chunk.length} cards</h1><div class="g">${cells.join("")}</div>`;
    await page.setContent(html);
    const file = path.join(outDir, `review_${direction}_${s + 1}.png`);
    await page.screenshot({ path: file, fullPage: true });
    files.push(file);
  }
  return files;
}

async function mainProd(opts) {
  const { chromium } = await import(PW);
  const all = JSON.parse(fs.readFileSync(CASES_JSON, "utf8"));
  const cases = Array.isArray(all) ? all : all.cases;
  const ids = JSON.parse(fs.readFileSync(path.resolve(opts.ids), "utf8"));
  // 他の run-state(自動run/手動レビュー)で done の id は、--force 無しではカードにしない
  const blockedIds = new Set();
  for (const n of ["run-state-0", "run-state-1", "run-state-2", "run-state-manual"]) {
    const p = path.join(opts.archiveDir, `${n}.json`);
    if (fs.existsSync(p)) for (const k of Object.keys(readJson(p, {}).done || {})) blockedIds.add(k);
  }
  const browser = await chromium.launch({ channel: "msedge" });
  try {
    const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    await page.goto(pathToFileURL(path.join(HERE, "title-card-template.html")).href);
    await page.evaluate(() => document.fonts.ready);
    const renderPng = async (dir, c) => {
      const res = await page.evaluate((s) => window.renderCard(s), SPEC_FNS[dir](c));
      await page.evaluate(() => document.fonts.ready);
      return { png: await page.locator("#card").screenshot(), overflow: res.overflow };
    };
    const r = await produceTitleCards({ ids, cases, direction: opts.direction, publicDir: opts.publicDir, archiveDir: opts.archiveDir, renderPng, blockedIds, force: opts.force });
    console.log(`written=${r.written.length} skipped=${r.skipped.length}${r.skipped.length ? " (" + r.skipped.join(",") + ")" : ""} warnings=${r.warnings.length} refused=${r.refused.length}`);
    for (const x of r.refused) console.log("REFUSED", x.id, x.reason, "(--force で上書き)");
    for (const w of r.warnings) console.log("WARN", w);
    const rctx = await browser.newContext({ viewport: { width: 2600, height: 1000 } });
    const sheets = await makeReviewSheets({ ids: r.written, publicDir: opts.publicDir, outDir: path.join(opts.archiveDir, "titlecards"), direction: opts.direction, page: await rctx.newPage() });
    console.log("sheets:\n" + sheets.join("\n"));
  } finally { await browser.close(); }
}

function parseArgs(argv) {
  const o = { ids: null, direction: "C", undo: false, force: false, publicDir: path.join(HERE, "..", "public"), archiveDir: DEFAULT_ARCHIVE };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--ids") o.ids = argv[++i];
    else if (a === "--direction") o.direction = String(argv[++i]).toUpperCase();
    else if (a === "--undo") o.undo = true;
    else if (a === "--force") o.force = true;
    else if (a === "--public") o.publicDir = path.resolve(argv[++i]);
    else if (a === "--archive") o.archiveDir = path.resolve(argv[++i]);
  }
  if (!["A", "B", "C"].includes(o.direction)) throw new Error("--direction must be A|B|C");
  return o;
}

async function main() {
  const { chromium } = await import(PW);
  const sharp = (await import("sharp")).default;
  const all = JSON.parse(fs.readFileSync(CASES_JSON, "utf8"));
  const arr = Array.isArray(all) ? all : all.cases;
  const samples = SAMPLE_IDS.map((id) => {
    const c = arr.find((x) => x.id === id);
    if (!c) throw new Error("sample not found: " + id);
    return c;
  });
  const cards = path.join(OUT_DIR, "cards");
  fs.mkdirSync(cards, { recursive: true });
  const templateUrl = pathToFileURL(path.join(HERE, "title-card-template.html")).href;

  const browser = await chromium.launch({ channel: "msedge" });
  const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  await page.goto(templateUrl);
  await page.evaluate(() => document.fonts.ready);

  const warnings = [];
  async function renderCard(dir, c, file) {
    const spec = SPEC_FNS[dir](c);
    const res = await page.evaluate((s) => window.renderCard(s), spec);
    await page.evaluate(() => document.fonts.ready);
    if (res.overflow.length) warnings.push(`${dir} ${spec.id}: overflow ${res.overflow.join(",")}`);
    await page.locator("#card").screenshot({ path: file });
    await sharp(file).resize(SM_W, SM_H).webp({ quality: 82 }).toFile(file.replace(/\.png$/, "-sm.webp"));
  }
  const all9 = [...samples, ...STRESS_CASES];
  for (const dir of ["A", "B", "C"]) {
    for (const c of all9) await renderCard(dir, c, path.join(cards, `${dir}_${c.id}.png`));
  }

  // シート (HTML→PNG)
  const img = (dir, id, w = W) => `<img src="${pathToFileURL(path.join(cards, `${dir}_${id}.png`)).href}" width="${w}">`;
  const sheetHtml = (body, w, extra = "") => `<!doctype html><meta charset=utf-8><style>
    body{margin:0;background:#222;font-family:'Segoe UI',sans-serif;color:#fff;width:${w}px}
    .hd{display:flex;align-items:center;gap:40px;padding:30px 40px;background:#000}
    .big{font:900 220px/1 'Segoe UI',sans-serif}
    .g{display:grid;gap:24px;padding:24px;box-sizing:border-box}
    .t{position:relative}.t img{display:block}
    .lab{position:absolute;left:0;top:0;background:#000;color:#fff;font:900 56px/1 'Segoe UI';padding:8px 22px}
    .cap{font:14px 'Consolas',monospace;color:#9ab;padding:4px 0 0}${extra}</style>${body}`;
  const shot = async (html, file, w) => {
    const p = await ctx.newPage();
    await p.setViewportSize({ width: w, height: 800 });
    const tmp = path.join(OUT_DIR, "_sheet_tmp.html");
    fs.writeFileSync(tmp, html);
    await p.goto(pathToFileURL(tmp).href);
    await p.waitForLoadState("load");
    await p.screenshot({ path: file, fullPage: true });
    await p.close();
    fs.unlinkSync(tmp);
  };
  const SW = 3 * W + 4 * 24;
  for (const dir of ["A", "B", "C"]) {
    const tile = (c) => `<div><div class=t>${img(dir, c.id)}</div><div class=cap>${c.id}</div></div>`;
    await shot(sheetHtml(`<div class=hd><div class=big>${dir}</div><div>Title card direction ${dir} · 1280x720 · real size</div></div><div class=g style="grid-template-columns:repeat(3,${W}px)">${samples.map(tile).join("")}</div>`, SW), path.join(OUT_DIR, `sheet_${dir}.png`), SW);
    await shot(sheetHtml(`<div class=hd><div class=big>${dir}</div><div>Stress test: Thai / Arabic / Korean / Chinese / very long / missing fields</div></div><div class=g style="grid-template-columns:repeat(3,${W}px)">${STRESS_CASES.map(tile).join("")}</div>`, SW), path.join(OUT_DIR, `sheet_stress_${dir}.png`), SW);
  }
  // 比較: 同じ3事例 x A/B/C
  const cmpIds = ["din-magazine-in-all-forms", "saylists-warner-music-apple", "se-al-ticas-del-autocuidado-volvo-trucks-chile-2026"];
  const CW = 960;
  const cmpBody = cmpIds.map((id) => ["A", "B", "C"].map((d) => `<div class=t>${img(d, id, CW)}<div class=lab>${d}</div></div>`).join("")).join("");
  const cw = 3 * CW + 4 * 24;
  await shot(sheetHtml(`<div class=g style="grid-template-columns:repeat(3,${CW}px)">${cmpBody}</div>`, cw), path.join(OUT_DIR, "sheet_compare.png"), cw);

  // サイト一覧グリッドのモック (aspect-square + object-cover, 実サムネと交互)
  const realIds = ["0-mappa-2021", "10-pm-bed-verts", "coca-cola-chicken-screams-for-coke", "heinz-coincidence", "xbox-missing-managers", "ikea-alsulaiman-is-that-a-pinntorp"];
  const pubDir = path.join(HERE, "..", "public", "thumbnails");
  const real = realIds.map((id) => {
    const f = ["jpg", "png", "webp"].map((e) => path.join(pubDir, `${id}.${e}`)).find((p) => fs.existsSync(p));
    const c = arr.find((x) => x.id === id) || { id, title: id };
    return { c, file: f };
  }).filter((r) => r.file);
  const tcPick = [["A", samples[0]], ["B", samples[2]], ["C", samples[5]], ["A", samples[8]], ["B", samples[4]], ["C", samples[7]]];
  const items = [];
  for (let i = 0; i < 6; i++) {
    const [d, c] = tcPick[i];
    items.push({ src: pathToFileURL(path.join(cards, `${d}_${c.id}.png`)).href, c, badge: d });
    if (real[i]) items.push({ src: pathToFileURL(real[i].file).href, c: real[i].c, badge: "real" });
  }
  const cellW = 330;
  const cell = (it) => `<div style="background:#fff;position:relative"><div style="aspect-ratio:1;overflow:hidden;position:relative"><img src="${it.src}" style="width:100%;height:100%;object-fit:cover;display:block"><span style="position:absolute;left:6px;top:6px;background:#000;color:#fff;font:700 12px sans-serif;padding:2px 6px">${it.badge}</span></div><div style="padding:14px 14px 12px"><div style="font:900 11px sans-serif;letter-spacing:.2em;color:#111">RM</div><div style="font:900 16px/1.2 'Helvetica Neue',Arial,'Noto Sans JP',sans-serif;margin:10px 0 6px;color:#111">${esc(it.c.title)}</div><div style="font:12px sans-serif;color:#666">${esc(it.c.client || "")}</div></div></div>`;
  const gridW = 4 * cellW + 3 + 48;
  await shot(`<!doctype html><meta charset=utf-8><body style="margin:0;background:#eeece7;font-family:'Helvetica Neue',Arial,'Noto Sans JP',sans-serif"><div style="padding:24px"><div style="display:grid;grid-template-columns:repeat(4,${cellW}px);gap:1px;background:#d1d5db">${items.map(cell).join("")}</div></div>`, path.join(OUT_DIR, "grid_mock.png"), gridW);

  await browser.close();
  console.log(warnings.length ? "WARN\n" + warnings.join("\n") : "no overflow warnings");
  console.log("done ->", OUT_DIR);
}
function esc(s) { return String(s ?? "").replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[m]); }

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const o = parseArgs(process.argv.slice(2));
  const run = o.undo ? undoTitleCards(o).then((r) => console.log(`undo: restored=${r.restored} removed=${r.removed}`)) : o.ids ? mainProd(o) : main();
  run.catch((e) => { console.error(e); process.exit(1); });
}
