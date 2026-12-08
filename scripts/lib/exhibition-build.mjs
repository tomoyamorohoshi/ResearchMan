/**
 * Exhibition 日次ジョブの中核ロジック（SPEC §5.1 ステップ1・4）。純関数 + 依存注入（ネットワーク/ファイルは deps 経由）。
 *
 * - applyStatusUpdate: 全件の status を再計算し statusAsOf を更新（削除しない）
 * - findDuplicate / diffDates / applyUpdate: dedupe と会期変更の差分更新
 * - verifyOfficialPage: 公式ページを再取得し、日付・会場が候補 JSON と一致するか機械照合
 *   （Claude の主張だけで追加しない。不一致は unverified）
 * - processCandidates: 候補 → 追加/更新/unverified/reject/skip の振り分け
 *
 * 候補（Claude が返す JSON）の形:
 *   { title, artists[], venue, venueType, prefecture, city, startDate, endDate, admission, tags[], score,
 *     matchReason, officialUrl, sources[{name,url,kind}], excludeCategory, collectAll?, thumbnailSource?,
 *     origin?: "intake", intakeUrl? }
 *   excludeCategory: none | painting_oldmaster_ip | merch_event | showroom | ai_pictures（none 以外は hard 除外）
 */
import fs from "fs";
import { computeStatus, isValidYmd } from "./exhibition-status.mjs";
import { buildExhibitionId } from "./exhibition-slug.mjs";
import { normLink } from "./norm-link.mjs";
import { normTitle } from "./norm-title.mjs";
import { USER_PICK_BOOST_MAX, cleanWhy } from "./exhibition-userpicks.mjs";
import { isTabEventUrl, TAB_NAME, VERIFIED_VIA_TAB, VERIFIED_VIA_OWNER } from "./tab-url.mjs";

// audit-exhibition.mjs と同じ47都道府県（監査側はモジュールとして export していないため複製）
export const PREFECTURES = [
  "北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県",
  "茨城県", "栃木県", "群馬県", "埼玉県", "千葉県", "東京都", "神奈川県",
  "新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県", "岐阜県", "静岡県", "愛知県",
  "三重県", "滋賀県", "京都府", "大阪府", "兵庫県", "奈良県", "和歌山県",
  "鳥取県", "島根県", "岡山県", "広島県", "山口県",
  "徳島県", "香川県", "愛媛県", "高知県",
  "福岡県", "佐賀県", "長崎県", "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県",
];
export const VENUE_TYPES = ["museum", "alt_space", "corporate", "media_art_center", "gallery", "other"];
export const SOURCE_KINDS = ["official", "listing", "social", "news"];
export const HARD_EXCLUDE_CATEGORIES = ["painting_oldmaster_ip", "merch_event", "showroom", "ai_pictures"];

export const DEFAULTS = { addThreshold: 60, highlightThreshold: 80, maxAdd: 5, intakeBonus: 10 };

let _vocabCache = null;
function loadTagVocab() {
  if (!_vocabCache) {
    _vocabCache = JSON.parse(fs.readFileSync(new URL("../../data/exhibition-tag-vocabulary.json", import.meta.url), "utf-8")).Tag;
  }
  return _vocabCache;
}

const isHttpUrl = (u) => typeof u === "string" && /^https?:\/\//i.test(u);

// 公式URL・サムネ取得元として拒否するホスト（listing/SNS/動画。公式の個別ページではない）
const OFFICIAL_HOST_DENYLIST = [
  "x.com", "twitter.com", "t.co", "instagram.com", "facebook.com", "tiktok.com",
  "tokyoartbeat.com", "artscape.jp", "bijutsutecho.com",
  "fxtwitter.com", "fixupx.com", "vxtwitter.com", "youtube.com", "youtu.be",
];

/** http(s) かつ localhost/内部ホスト/IP直書きでない URL か（SSRF 対策。new URL の throw は false）。 */
export function isPublicHttpUrl(u) {
  if (!isHttpUrl(u)) return false;
  let host;
  try {
    host = new URL(u).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!host || host.includes(":") || host.startsWith("[")) return false; // IPv6 直書き
  if (/^\d+(\.\d+){0,3}$/.test(host)) return false; // IPv4 直書き（new URL が 2130706433 等も正規化済み）
  if (!host.includes(".")) return false; // intranet 名
  if (/(^|\.)(localhost|local|internal|lan|home|corp)$/.test(host)) return false;
  return true;
}

/** 公式ページとして使える URL か（公開 http(s) かつ listing/social の denylist ホストでない）。 */
export function isSafeOfficialUrl(u) {
  if (!isPublicHttpUrl(u)) return false;
  const host = new URL(u).hostname.toLowerCase();
  return !OFFICIAL_HOST_DENYLIST.some((d) => host === d || host.endsWith(`.${d}`));
}

/** title/venue 照合用キー（記号・空白・大小・全半角を無視）。 */
function normKey(s) {
  return normTitle(String(s || "").normalize("NFKC")).replace(/[^\p{L}\p{N}]/gu, "");
}

// ── status 更新 ──────────────────────────────────────────────

/**
 * 全件の status を today 基準で再計算し statusAsOf を更新する（入力は変更しない・削除しない）。
 * @returns {{data: object, transitions: {id:string, from:string, to:string}[]}}
 */
export function applyStatusUpdate(data, today) {
  const transitions = [];
  const items = (data.items || []).map((it) => {
    const status = computeStatus(it.startDate, it.endDate, today);
    if (status !== it.status) transitions.push({ id: it.id, from: it.status, to: status });
    return { ...it, status };
  });
  return { data: { ...data, statusAsOf: today, items }, transitions };
}

// ── dedupe / 差分更新 ────────────────────────────────────────

/**
 * 既存 items から候補と同一の展覧会を探す。
 * kind=link: 候補の公式URL/sources のいずれかが既存の link/sources の normLink と一致
 * kind=key : 正規化 (title, venue, startDate) が一致（TAB/美術手帖/artscape 由来の同一展）
 * 同会場・同題でも startDate が違えば別展（再演・巡回）として扱う。
 */
export function findDuplicate(items, cand) {
  const candLinks = [cand.officialUrl, ...(cand.sources || []).map((s) => s?.url)]
    .map((u) => normLink(u))
    .filter(Boolean);
  const candLinkSet = new Set(candLinks);
  const key = `${normKey(cand.title)}|${normKey(cand.venue)}|${cand.startDate}`;
  for (const item of items) {
    const itemLinks = [item.link, ...(item.sources || []).map((s) => s?.url)].map((u) => normLink(u)).filter(Boolean);
    if (itemLinks.some((l) => candLinkSet.has(l)) && !isTourLeg(item, cand)) return { item, kind: "link" };
    if (`${normKey(item.title)}|${normKey(item.venue)}|${item.startDate}` === key) return { item, kind: "key" };
  }
  return null;
}

/**
 * 投稿(trustOrigin の intake)用の重複判定。通常の findDuplicate に加え、同じ投稿(intakeUrl)由来の既存項目とも照合する（R2）。
 * 同一投稿の中の複数展示は正規化した会場（＋題名／開始日）で区別する: 同じ会場で、開始日が同じか題名が一方を含むなら同一展とみなす
 * （再調査などで題名が揺れても二重登録しない）。会場が違えば別展。
 */
export function findDuplicateIntake(items, cand) {
  const base = findDuplicate(items, cand);
  if (base) return base;
  const post = normLink(cand.intakeUrl);
  if (!post) return null;
  const t = normKey(cand.title);
  const v = normKey(cand.venue);
  for (const item of items) {
    if (normLink(item.intakeUrl) !== post || normKey(item.venue) !== v) continue;
    const it = normKey(item.title);
    if (item.startDate === cand.startDate || (t && it && (t.includes(it) || it.includes(t)))) return { item, kind: "post" };
  }
  return null;
}

/** 巡回展の別会場か: 会場が正規化で異なり、かつ会期が重ならない（公式URLが同一でも別展示として扱う）。 */
function isTourLeg(item, cand) {
  if (!cand.venue || normKey(cand.venue) === normKey(item.venue)) return false;
  if (!isValidYmd(cand.startDate) || !isValidYmd(cand.endDate) || !isValidYmd(item.startDate) || !isValidYmd(item.endDate)) return false;
  return cand.endDate < item.startDate || cand.startDate > item.endDate;
}
/** 既存と候補の会期・会場の差分（変更なしは null）。 */
export function diffDates(existing, cand) {
  const patch = {};
  if (cand.startDate && cand.startDate !== existing.startDate) patch.startDate = cand.startDate;
  if (cand.endDate && cand.endDate !== existing.endDate) patch.endDate = cand.endDate;
  if (cand.venue && normKey(cand.venue) !== normKey(existing.venue)) patch.venue = cand.venue;
  return Object.keys(patch).length ? patch : null;
}

/** 差分を適用し status を再計算する（id/addedAt/score/sources 等は不変）。 */
export function applyUpdate(existing, patch, today) {
  const next = { ...existing, ...patch };
  next.status = computeStatus(next.startDate, next.endDate, today);
  return next;
}

// ── 公式ページの機械照合 ─────────────────────────────────────

const ENTITIES = { "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'" };

/** HTML → 検索用プレーンテキスト（script/style/コメント/タグ除去・主要エンティティ解除）。 */
export function htmlToText(html) {
  return String(html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(nbsp|amp|lt|gt|quot|apos|#39);/g, (m) => ENTITIES[m] ?? m)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

const EN_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** text に ymd（YYYY-MM-DD）が各種表記（年あり/月日のみ/英語）で現れるか。 */
export function dateAppearsInText(text, ymd) {
  if (!isValidYmd(ymd)) return false;
  const raw = String(text || "").normalize("NFKC");
  const compact = compactSpacedChars(raw);
  const patterns = datePatterns(ymd);
  return patterns.some((re) => re.test(raw) || (compact !== raw && re.test(compact)));
}

function datePatterns(ymd, flags = "") {
  const [y, m, d] = ymd.split("-").map(Number);
  const md = `0?${m}`;
  const dd = `0?${d}`;
  return [
    new RegExp(`(?<!\\d)${y}\\s*[-/.年]\\s*${md}\\s*[-/.月]\\s*${dd}(?!\\d)`, flags),
    new RegExp(`(?<!\\d)${md}\\s*月\\s*${dd}\\s*日`, flags),
    new RegExp(`(?<![\\d/.])${md}\\s*[/.]\\s*${dd}(?![\\d])`, flags),
    new RegExp(`${EN_MONTHS[m - 1]}[a-z]*\\.?\\s*${dd}(?!\\d)`, `i${flags}`),
    new RegExp(`(?<!\\d)${dd}\\s*(?:st|nd|rd|th)?\\s*${EN_MONTHS[m - 1]}[a-z]*`, `i${flags}`),
  ];
}

// 範囲表記の間に挟まってよいもの: 区切り・括弧付き曜日・英語曜日・「曜日 or 日」が直後に付く中間日。
// 裸の数字（"11 27" "03-27" "10-18時"）は中間日にしない。
const WD_EN = String.raw`(?:m\s?o\s?n|t\s?u\s?e|w\s?e\s?d|t\s?h\s?u|f\s?r\s?i|s\s?a\s?t|s\s?u\s?n)`;
const WD_PAREN_HEAD = String.raw`\(\s*(?:[月火水木金土日祝]|${WD_EN})`;
const RANGE_FILLER = String.raw`(?:[\s,、・–—〜~-]|${WD_PAREN_HEAD}[^)]{0,6}\)|${WD_EN}[a-z]{0,6}(?![a-z])|(?<!\d\s?)\d(?:\s?\d)?(?!\s?\d)(?:日|(?=\s*(?:${WD_PAREN_HEAD}|${WD_EN}))))`;
// 終了日の直後の肯定的な境界: 日 / 曜日 / ",年4桁" / ・ / 文末・句読点・空白+（数字・ハイフン・英月名・単位以外）
const EN_MONTH_RE = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)";
const END_BOUNDARY = String.raw`(?:日|(?=\s*(?:${WD_PAREN_HEAD}|${WD_EN}(?![a-z])))|\s*,\s*2\s?0\s?\d\s?\d(?!\d)|・|(?=$|[。、;)\]】]|\.(?!\d)|\s+(?!\d|-|${EN_MONTH_RE}|[年月時歳点名人円日])))`;
const RANGE_TAIL_MAX = 40;

/**
 * 月を省略した会期表記（"10/24(Sat)25(Sun)27(Tue)" "11/4–8" "10月24日〜27日"）の終了日照合。
 * 開始日の表記の直後 RANGE_TAIL_MAX 文字以内に、同年同月の終了日の「日」だけが
 * 区切り・曜日・中間日だけを挟んで現れる場合に true。
 */
function rangeEndAppearsInText(text, startYmd, endYmd) {
  if (!isValidYmd(startYmd) || !isValidYmd(endYmd)) return false;
  if (startYmd.slice(0, 7) !== endYmd.slice(0, 7) || endYmd <= startYmd) return false;
  const endDay = Number(endYmd.slice(8, 10));
  const endDigits = String(endDay).split("").join(String.raw`\s?`);
  const endRe = new RegExp(String.raw`(${RANGE_FILLER}*?(?<!\d\s?)0?${endDigits}(?!\s?\d))${END_BOUNDARY}`, "iy");
  const raw = String(text || "").normalize("NFKC");
  const compact = compactSpacedChars(raw);
  const startPatterns = datePatterns(startYmd, "g");
  for (const hay of compact !== raw ? [raw, compact] : [raw]) {
    for (const re of startPatterns) {
      for (const mt of hay.matchAll(re)) {
        endRe.lastIndex = mt.index + mt[0].length;
        const m = endRe.exec(hay);
        if (m && m[1].length <= RANGE_TAIL_MAX) return true;
      }
    }
  }
  return false;
}

/**
 * 字間スペース（1文字ずつ span で囲んだ letter-spacing 表記: "2 0 2 6 年 7 月 7 日"）対策。
 * 日付を構成する1文字トークン（数字・年月日・区切り記号）が空白区切りで3つ以上連続する区間だけ空白を詰める。
 * 通常の語間スペース（"10月 2 日 4 日" のような短い連続）は詰めない（別日付への誤一致防止）。
 */
function compactSpacedChars(text) {
  const isDateChar = (tk) => tk.length === 1 && /[\d年月日/.\-〜~–:]/.test(tk);
  const out = [];
  let run = [];
  const flush = () => {
    if (run.length >= 3 && run.some((tk) => /\d/.test(tk))) out.push(run.join(""));
    else out.push(...run);
    run = [];
  };
  for (const tk of text.split(/\s+/)) {
    if (isDateChar(tk)) run.push(tk);
    else {
      flush();
      out.push(tk);
    }
  }
  flush();
  return out.join(" ");
}

// 単独では会場/題名の根拠にならない汎用語（これだけの一致は無効）
const GENERIC_WORDS = [
  "gallery", "museum", "art", "arts", "center", "centre", "hall", "space", "studio", "foundation", "institute", "tokyo", "japan",
  "ミュージアム", "ギャラリー", "美術館", "博物館", "アート", "センター", "ホール", "スペース", "スタジオ", "東京", "日本",
];
const stripGeneric = (tk) => GENERIC_WORDS.reduce((acc, g) => acc.split(g).join(""), tk);

const GENERIC_HEAD_WORDS = ["東京都", "都内", "全国", "国内", "その", "各所", "各地", "市内", "県内", "都心", "関東", "関西"];
const stripGenericHead = (h) => GENERIC_HEAD_WORDS.reduce((acc, g) => acc.split(g).join(""), h.normalize("NFKC")).replace(/[\s、,・]/g, "");

/** 会場名が text に現れるか（空白除去の全体一致、または汎用語を除いた最長トークン(3字以上)の一致）。汎用語だけの一致は無効。 */
export function venueAppearsInText(text, venue) {
  const collapse = (s) => String(s || "").normalize("NFKC").toLowerCase().replace(/\s+/g, "");
  const hay = collapse(text);
  const whole = collapse(venue);
  if (!whole) return false;
  // 「アーツ前橋 ほか前橋市内各所」のような「主会場 ほか〜」は、主会場名だけの一致でも通す（ほか以降だけでは通さない）
  // 区切りは「ほか」のみ（「他」は「その他」「他館」等で誤爆する）。主会場部分は4字以上で、「都内」「全国」等の汎用語を除いて固有名が残ること
  const head = String(venue || "").split("ほか")[0].replace(/[\s、,・]+$/, "").trim();
  if (head.length >= 4 && head !== String(venue).trim() && stripGenericHead(head).length >= 2 && venueAppearsInText(text, head)) return true;
  // 汎用語のみの会場名は照合不能。残りが CJK を含めば1文字でも可（森美術館 → 森）、ラテン等は2文字以上
  const core = stripGeneric(whole).replace(/[^\p{L}\p{N}]/gu, "");
  const hasCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(core);
  if (core.length < (hasCjk ? 1 : 2)) return false;
  if (hay.includes(whole)) return true;
  const tokens = String(venue || "")
    .normalize("NFKC")
    .toLowerCase()
    .split(/[\s・＠@()（）/\-–—,、]+/)
    .filter((tk) => tk && !/^\d+[f階]$/.test(tk) && tk.length >= 3 && stripGeneric(tk).length >= 3);
  if (!tokens.length) return false;
  const longest = tokens.reduce((a, b) => (b.length > a.length ? b : a));
  return hay.includes(longest);
}

/**
 * 展覧会名の主要トークンが text に現れるか。全体一致、または汎用語・数字のみでない3字以上のトークンの一致。
 * 3字以上のトークンが無い短い題名は全体一致のみ（日付や会場名だけの一致で通さない）。
 */
export function titleAppearsInText(text, title) {
  const collapse = (s) => String(s || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const hay = collapse(text);
  const whole = collapse(title);
  if (whole.length < 1) return false;
  if (hay.includes(whole) && stripGeneric(whole).length >= 1 && !/^\d+$/.test(whole)) return true;
  const tokens = String(title || "")
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((tk) => tk.length >= 3 && !/^\d+$/.test(tk) && stripGeneric(tk).length >= 3);
  return tokens.some((tk) => hay.includes(tk));
}

/**
 * 公式ページを再取得し、200・開始日・終了日・会場が候補と一致することを確認する。
 * @param {object} cand
 * @param {{fetchHtml:(url:string)=>Promise<{status:number, body:string}|null>}} deps
 * @returns {Promise<{ok:true}|{ok:false, reason:string}>}
 */
export async function verifyOfficialPage(cand, deps, { detectEmpty = false } = {}) {
  const f = await fetchOfficialText(cand, deps);
  if (!f.ok) return f;
  // 200 だが JS 描画で本文に日付表記が皆無 → 内容を読み取れていない（取得失敗扱い）。投稿(trustOrigin の intake)経路だけで判定する
  if (detectEmpty && !hasDateLikeText(f.text)) return { ok: false, reason: "official-empty-page: 日付表記が1つも無い（JavaScript 描画の可能性）" };
  return checkOfficialText(cand, f.text);
}

/** text に日付らしき表記（年/月日/数字区切り/英語月名＋日）が1つでもあるか。 */
export function hasDateLikeText(text) {
  const t = String(text || "").normalize("NFKC");
  const compact = compactSpacedChars(t);
  const res = [
    /\d{4}\s*年/,
    /\d{1,2}\s*月\s*\d{1,2}\s*日/,
    /(?<![\d/.])\d{1,2}\s*[/.]\s*\d{1,2}(?!\d)/,
    /(?<!\d)\d{4}\s*[-/.]\s*\d{1,2}/,
    /\d{1,2}\s*月/, // 月だけ・月上旬など
    /(?:令和|平成|昭和)\s*\d{1,2}\s*年/,
    new RegExp(`(?:${EN_MONTHS.join("|")})[a-z]*\\.?,?\\s*\\d{4}`, "i"), // November 2026
    new RegExp(`(?:${EN_MONTHS.join("|")})[a-z]*\\.?\\s*\\d{1,2}(?!\\d)`, "i"),
    new RegExp(`(?<!\\d)\\d{1,2}\\s*(?:st|nd|rd|th)?\\s*(?:${EN_MONTHS.join("|")})[a-z]*`, "i"),
  ];
  return res.some((re) => re.test(t) || (compact !== t && re.test(compact)));
}

/** 公式ページを取得してプレーンテキスト化する（fetch は1回。照合は checkOfficialText）。 */
async function fetchOfficialText(cand, { fetchHtml }) {
  if (!isHttpUrl(cand.officialUrl)) return { ok: false, reason: "official-url-invalid" };
  if (!isSafeOfficialUrl(cand.officialUrl)) return { ok: false, reason: "official-url-rejected: listing/social/internal host" };
  let res;
  try {
    res = await fetchHtml(cand.officialUrl);
  } catch (e) {
    return { ok: false, reason: `official-fetch-error: ${e.message}` };
  }
  if (!res) return { ok: false, reason: "official-fetch-failed" };
  if (res.status !== 200) return { ok: false, reason: `official-status-${res.status}` };
  return { ok: true, text: htmlToText(res.body) };
}

/**
 * TAB 展示ページを取得して checkOfficialText と同じ照合（開始日・終了日・会場・展示名）を行う。
 * 理由コードは official- ではなく tab- 接頭（返信文で TAB 照合失敗と分かるように）。
 */
// 公式ページ取得失敗の理由コード（fetchOfficialText が返すもの）。*-mismatch は含めない
const OFFICIAL_UNREACHABLE_RE = /^official-(status-|fetch-error|fetch-failed|empty-page)/;

async function verifyTabPage(cand, tabUrl, { fetchHtml }) {
  let res;
  try {
    res = await fetchHtml(tabUrl);
  } catch (e) {
    return { ok: false, reason: `tab-fetch-error: ${e.message}` };
  }
  if (!res) return { ok: false, reason: "tab-fetch-failed" };
  if (res.status !== 200) return { ok: false, reason: `tab-status-${res.status}` };
  const c = checkOfficialText(cand, htmlToText(res.body));
  return c.ok ? c : { ok: false, reason: c.reason.replace(/^official-/, "tab-") };
}

/** 既存エントリの公式ページ（link、無ければ sources の official）を取得してテキスト化。url 単位でキャッシュ。 */
async function fetchExistingOfficialText(item, deps, cache) {
  const url = [item.link, ...(item.sources || []).filter((s) => s && s.kind === "official").map((s) => s.url)].find((u) => isHttpUrl(u) && isSafeOfficialUrl(u));
  if (!url) return { ok: false, reason: "existing-official-url-missing" };
  if (!cache.has(url)) cache.set(url, fetchOfficialText({ officialUrl: url }, deps));
  return cache.get(url);
}
function checkOfficialText(cand, text) {
  if (!dateAppearsInText(text, cand.startDate)) return { ok: false, reason: `official-date-mismatch: startDate ${cand.startDate} not found` };
  if (!dateAppearsInText(text, cand.endDate) && !rangeEndAppearsInText(text, cand.startDate, cand.endDate)) return { ok: false, reason: `official-date-mismatch: endDate ${cand.endDate} not found` };
  if (!venueAppearsInText(text, cand.venue)) return { ok: false, reason: `official-venue-mismatch: ${cand.venue}` };
  if (!titleAppearsInText(text, cand.title)) return { ok: false, reason: `official-title-mismatch: ${cand.title}` };
  return { ok: true };
}

// ── 候補の振り分け ───────────────────────────────────────────

// 候補（Claude 出力）の型不正を吸収する。非文字列は String 化（オブジェクト/配列/null は空文字）、配列項目は配列化
const STRING_FIELDS = [
  "title", "venue", "venueType", "prefecture", "city", "startDate", "endDate", "admission", "matchReason",
  "officialUrl", "officialName", "slugTitle", "slugVenue", "thumbnailSource", "intakeUrl", "excludeCategory", "origin", "pickWhy",
];
const asArray = (v) => (Array.isArray(v) ? v : v == null || v === "" ? [] : [v]);
function sanitizeCandidate(raw) {
  const c = { ...raw };
  for (const k of STRING_FIELDS) {
    const v = c[k];
    if (typeof v === "string") continue;
    if (typeof v === "number" || typeof v === "boolean") c[k] = String(v);
    else if (v === undefined) delete c[k];
    else c[k] = "";
  }
  c.artists = asArray(raw.artists).filter((a) => typeof a === "string" && a.trim());
  c.tags = asArray(raw.tags).filter((t) => typeof t === "string");
  c.sources = asArray(raw.sources).filter((x) => x && typeof x === "object" && !Array.isArray(x) && typeof x.url === "string");
  c.score = Number(raw.score);
  c.userPickBoost = Number(raw.userPickBoost) || 0;
  if (c.thumbnailSource !== undefined && !isPublicHttpUrl(c.thumbnailSource)) delete c.thumbnailSource;
  return c;
}

function normalizePrefecture(p) {
  const s = String(p || "").trim();
  if (PREFECTURES.includes(s)) return s;
  return PREFECTURES.find((x) => x.slice(0, -1) === s) || null;
}

/** intakeBonus・collectAll 補正の前の素点（0〜100）。 */
function rawScore(cand) {
  return Math.max(0, Math.min(100, Math.round(Number(cand.score) || 0)));
}

/** 自動発見の userPick 加点（0〜USER_PICK_BOOST_MAX に機械的に clamp。intake・collectAll には付けない）。 */
function userPickBoostOf(cand) {
  if (cand.origin === "intake" || cand.collectAll) return 0;
  return Math.max(0, Math.min(USER_PICK_BOOST_MAX, Math.round(Number(cand.userPickBoost) || 0)));
}

function effectiveScore(cand, opts) {
  let s = rawScore(cand);
  if (cand.origin === "intake") s = Math.min(100, s + opts.intakeBonus);
  else s = Math.min(100, s + userPickBoostOf(cand));
  if (cand.collectAll) s = Math.max(s, opts.addThreshold);
  return s;
}

function buildSources(cand, tabUrl = null) {
  // TAB 確認の展示は公式 source が無い（TAB 展示ページを listing として先頭に置く）
  const out = [tabUrl
    ? { name: TAB_NAME, url: tabUrl, kind: "listing" }
    : { name: (typeof cand.officialName === "string" && cand.officialName) || "公式", url: cand.officialUrl, kind: "official" }];
  const seen = new Set([normLink(tabUrl || cand.officialUrl)]);
  const extra = [...(cand.sources || [])];
  if (cand.origin === "intake" && cand.intakeUrl) extra.push({ name: "ユーザー投稿", url: cand.intakeUrl, kind: "social" });
  for (const s of extra) {
    if (!s || !isHttpUrl(s.url)) continue;
    const key = normLink(s.url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    let hostname = "";
    try {
      hostname = new URL(s.url).hostname;
    } catch {
      continue;
    }
    out.push({ name: (typeof s.name === "string" && s.name) || hostname, url: s.url, kind: SOURCE_KINDS.includes(s.kind) && s.kind !== "official" ? s.kind : "listing" });
  }
  return out;
}

const SOCIAL_HOST_RE = /(^|\.)(x\.com|twitter\.com|t\.co|instagram\.com|facebook\.com|tiktok\.com|fxtwitter\.com|fixupx\.com|vxtwitter\.com|youtube\.com|youtu\.be)$/i;

/** ownerIntake の候補で、事実確認系の失敗を記録せず上位（handleOwner）へ返すための内部シグナル。 */
class SoftFail extends Error {
  constructor(kind, reason, detail = "") {
    super(reason);
    this.kind = kind;
    this.reason = reason;
    this.detail = detail;
  }
}
/** 選定理由が空の投稿者確認展示に入れる定型文（公式にある値ではなく、投稿された事実だけを述べる）。 */
export const OWNER_MATCH_REASON = "オーナーが投稿した展示。";

/**
 * 候補を検証して data へ反映する。data は変更せず新しい data を返す（書き込みは呼び出し側）。
 * @param {object} p
 * @param {object} p.data           { version, statusAsOf, items }
 * @param {object[]} p.candidates
 * @param {string} p.today          JST YYYY-MM-DD
 * @param {object} p.deps           { fetchHtml, saveThumb(id, cand)->path|null, now()->ISO }
 * @param {object} [p.opts]         { ownerIntake(true かつ trustOrigin:true の intake 候補だけ「原則失敗させない」: 失敗時は deps.reinvestigate(cand, reason) を1回呼んで再照合 → なお失敗なら verifiedVia:"owner-intake" で追加。終了済みは ended で追加。会期未発表は戻り値 pending。docs/INTAKE_NO_FAIL.md), trustOrigin(true は intake 経路だけ。false/未指定なら候補の origin/intakeUrl を無視して auto 扱い＝LLM 出力による偽装防止), protectIds(同一実行で追加済みid。会期更新しない), addThreshold, highlightThreshold, maxAdd, intakeBonus, dryRun, tagVocab, reservedIds }
 */
export async function processCandidates({ data, candidates, today, deps, opts = {} }) {
  const o = { ...DEFAULTS, ...opts };
  const vocab = new Set(o.tagVocab || loadTagVocab());
  let items = applyStatusUpdate(data, today).data.items;
  const protect = new Set(o.protectIds || []);
  const taken = new Set([...items.map((i) => i.id), ...(o.reservedIds || [])]);
  const pageCache = new Map(); // 既存エントリの公式ページ取得結果（同一実行内で1URL1回）

  const added = [];
  const updated = [];
  const unverified = [];
  const rejected = [];
  const skipped = [];
  const userPicks = []; // 素点が閾値未満だったのに投稿(intake)され追加された展示 → likes.userPicks の記録対象（呼び出し側が反映）
  const pending = []; // 会期未発表の投稿（ownerIntake のみ）。呼び出し側が保留リストへ積み、日次ジョブで再調査する

  // intake（オーナーの明示投稿＝興味あり）は好みスコア閾値・hard 除外では落とさない。事実確認系は intake でも従来どおり
  const isIntake = (c) => c.origin === "intake";

  const reject = (cand, reason, detail = "") => rejected.push({ title: cand.title, reason, detail, link: cand.officialUrl || "", intakeUrl: cand.intakeUrl });
  const unver = (cand, reason) =>
    unverified.push({
      title: cand.title, venue: cand.venue, startDate: cand.startDate || null, endDate: cand.endDate || null,
      link: cand.officialUrl || "", reason, ...(cand.intakeUrl ? { intakeUrl: cand.intakeUrl } : {}), at: deps.now(),
    });

  // null/非オブジェクトを除外し、型不正を吸収してから並べ替える（sort 中の throw で run 全体が落ちない）
  const sane = [];
  for (const raw of Array.isArray(candidates) ? candidates : []) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      rejected.push({ title: "(invalid)", reason: "invalid-candidate", detail: "not an object", link: "" });
      continue;
    }
    const c = sanitizeCandidate(raw);
    if (!o.trustOrigin) {
      delete c.origin;
      delete c.intakeUrl;
    }
    sane.push(c);
  }
  // スコア上位を優先（日次上限が効くときに良い候補が残るように）
  const ordered = sane.sort((a, b) => effectiveScore(b, o) - effectiveScore(a, o));
  let capped = 0;

  // ownerIntake（オーナーの投稿を原則失敗させない）: trustOrigin の intake 候補だけ。auto・trustOrigin なしには一切効かない
  const isOwnerCand = (c) => o.ownerIntake === true && o.trustOrigin === true && isIntake(c);

  // ownerIntake 用: 確認元 URL を実際に取得して 200 かを見る（同一実行内で1URL1回）。SNS・投稿URL自身・内部ホストは対象外
  const probeCache = new Map();
  const probe = (url) => {
    if (!probeCache.has(url)) {
      probeCache.set(url, (async () => {
        try {
          const r = await deps.fetchHtml(url);
          return r && r.status === 200 ? { ok: true, text: htmlToText(r.body) } : { ok: false, text: "" };
        } catch {
          return { ok: false, text: "" };
        }
      })());
    }
    return probeCache.get(url);
  };
  const isFetchableSource = (u, intakeUrl) =>
    isPublicHttpUrl(u) && normLink(u) !== normLink(intakeUrl) && !SOCIAL_HOST_RE.test(new URL(u).hostname);
  // 取得元を順に試してサムネだけ保存する（urls の各 URL を officialUrl 扱いで saveThumb に渡す。最後に投稿URL）
  const trySaveThumbElsewhere = async (id, cand, urls) => {
    const tried = new Set();
    for (const u of [cand.thumbnailSource, ...urls, ...(cand.sources || []).map((s) => s?.url), cand.intakeUrl]) {
      if (!isPublicHttpUrl(u) || tried.has(u)) continue;
      tried.add(u);
      const t = await Promise.resolve(deps.saveThumb(id, { ...cand, officialUrl: u, thumbnailSource: u === cand.thumbnailSource ? u : undefined })).catch(() => null);
      if (typeof t === "string" && t.trim()) return t;
    }
    return null;
  };

  // collect=true（ownerIntake 候補）のとき、事実確認系の失敗は記録せず SoftFail で呼び出し元に返す（再調査→投稿者確認追加へ）
  const handle = async (cand0, collect = false) => {
    let cand = cand0;
    if (!cand.title.trim() || !cand.venue.trim()) {
      rejected.push({ title: cand.title || "(no title)", reason: "invalid-candidate", detail: "title/venue required", link: cand.officialUrl || "" });
      return;
    }
    const fail = (kind, reason, detail = "") => {
      if (collect) throw new SoftFail(kind, reason, detail);
      return kind === "unver" ? unver(cand, reason) : reject(cand, reason, detail);
    };
    // 公式 URL が空/不可のとき、投稿(intake かつ trustOrigin)に限り TAB 展示ページを確認元にできる（自動発見では常に null）
    let tabUrl = null;
    // 公式 URL は有効だが取得できない（403 等のボット拒否）ときの救済先。投稿(trustOrigin の intake)のときだけ非 null
    const tabCandidate = o.trustOrigin === true && isIntake(cand)
      ? [cand.intakeUrl, cand.officialUrl, ...(cand.sources || []).map((s) => s?.url)].find((u) => isTabEventUrl(u) && isPublicHttpUrl(u)) || null
      : null;
    if (!isHttpUrl(cand.officialUrl) || !isSafeOfficialUrl(cand.officialUrl)) {
      tabUrl = tabCandidate;
      if (!tabUrl) {
        if (!isHttpUrl(cand.officialUrl)) return fail("unver", "official-url-missing");
        return fail("unver", "official-url-rejected（listing/SNS/内部ホスト/不正URLは公式として不可）");
      }
    }
    if (!isValidYmd(cand.startDate) || !isValidYmd(cand.endDate)) return fail("unver", "会期不明（startDate/endDate が不正または欠落）");
    if (cand.startDate > cand.endDate) return fail("reject", "start-after-end");
    // ownerIntake では終了済みも status:"ended" で追加する（reject しない）
    if (cand.endDate < today && !collect) return reject(cand, "already-ended");
    if (!isIntake(cand) && cand.excludeCategory && cand.excludeCategory !== "none") return reject(cand, "hard-exclusion", cand.excludeCategory);
    const prefecture = normalizePrefecture(cand.prefecture);
    if (!prefecture) return fail("reject", "invalid-prefecture", String(cand.prefecture));

    // dedupe。一致したら追加せず、会期・会場の変更だけ（公式で裏取りできた場合に限り）追従する
    // 投稿(trustOrigin の intake)が TAB URL 由来のときは、その TAB URL でも既存の TAB 確認済み展示と重複判定する
    const trustedIntake = o.trustOrigin === true && isIntake(cand);
    const dupCand = tabUrl
      ? { ...cand, officialUrl: tabUrl }
      : trustedIntake && isTabEventUrl(cand.intakeUrl)
        ? { ...cand, sources: [...(cand.sources || []), { url: cand.intakeUrl }] }
        : cand;
    const dup = trustedIntake ? findDuplicateIntake(items, dupCand) : findDuplicate(items, dupCand);
    if (dup) {
      // 昇格: TAB 確認済みの既存展示に、投稿が公式個別ページ URL を持ち、その公式ページで照合に通れば公式へ切り替える
      if ((dup.item.verifiedVia === VERIFIED_VIA_TAB || dup.item.verifiedVia === VERIFIED_VIA_OWNER) && trustedIntake && !protect.has(dup.item.id) && isHttpUrl(cand.officialUrl) && isSafeOfficialUrl(cand.officialUrl)) {
        const f = await fetchOfficialText(cand, deps);
        if (f.ok && checkOfficialText(cand, f.text).ok) {
          const { verifiedVia: _drop, ...rest } = dup.item;
          const patch = diffDates(dup.item, cand) || {};
          const officialSource = { name: (typeof cand.officialName === "string" && cand.officialName) || "公式", url: cand.officialUrl, kind: "official" };
          const key = normLink(cand.officialUrl);
          const next = applyUpdate(
            { ...rest, link: cand.officialUrl, sources: [officialSource, ...(dup.item.sources || []).filter((s) => normLink(s?.url) !== key)] },
            patch,
            today,
          );
          items = items.map((i) => (i.id === dup.item.id ? next : i));
          protect.add(dup.item.id);
          updated.push({ id: dup.item.id, title: dup.item.title, patch: { ...patch, link: cand.officialUrl } });
          return;
        }
      }
      // 同じ投稿由来の同一展（題名の揺れなど）は追加も更新もしない
      if (dup.kind === "post") { skipped.push({ title: cand.title, reason: "duplicate", existingId: dup.item.id }); return; }
      const patch = diffDates(dup.item, cand);
      // 同一実行で追加済みの展示は更新しない（ラウンドごとに Claude の返す日付が揺れて上書きされるのを防ぐ）
      if (protect.has(dup.item.id)) { skipped.push({ title: cand.title, reason: "duplicate", existingId: dup.item.id }); return; }
      // TAB 確認の既存展示は公式ページが無い（会期追従の根拠を再取得できない）→ 追従せず skip（昇格できなかった場合。返信文で案内）
      if (dup.item.verifiedVia === VERIFIED_VIA_TAB) { skipped.push({ title: cand.title, reason: "duplicate-existing-tab-verified", existingId: dup.item.id }); return; }
      // 投稿者確認の既存展示も同様に会期追従の根拠が無い
      if (dup.item.verifiedVia === VERIFIED_VIA_OWNER) { skipped.push({ title: cand.title, reason: "duplicate", existingId: dup.item.id }); return; }
      if (!patch) { skipped.push({ title: cand.title, reason: "duplicate", existingId: dup.item.id }); return; }
      // 根拠は既存エントリ自身の公式ページ（候補の officialUrl は別ページのことがあるため使わない）
      const f = await fetchExistingOfficialText(dup.item, deps, pageCache);
      if (!f.ok) { skipped.push({ title: cand.title, reason: `duplicate-existing-page-unavailable: ${f.reason}`, existingId: dup.item.id }); return; }
      // 既存値が公式ページ上でまだ見つかるなら根拠は失われていない → 揺れた候補値でパッチしない
      const effective = {};
      if (patch.startDate && !dateAppearsInText(f.text, dup.item.startDate)) effective.startDate = patch.startDate;
      if (patch.endDate && !dateAppearsInText(f.text, dup.item.endDate) && !rangeEndAppearsInText(f.text, dup.item.startDate, dup.item.endDate)) effective.endDate = patch.endDate;
      if (patch.venue && !venueAppearsInText(f.text, dup.item.venue)) effective.venue = patch.venue;
      if (!Object.keys(effective).length) { skipped.push({ title: cand.title, reason: "duplicate-existing-still-valid", existingId: dup.item.id }); return; }
      // 照合は title 常時 + effective に含まれる項目のみ（残った既存値の項目は候補値が公式に無くてもよい）
      let fail = null;
      if (effective.startDate && !dateAppearsInText(f.text, effective.startDate)) fail = `official-date-mismatch: startDate ${effective.startDate} not found`;
      else if (effective.endDate && !dateAppearsInText(f.text, effective.endDate) && !rangeEndAppearsInText(f.text, effective.startDate || dup.item.startDate, effective.endDate)) fail = `official-date-mismatch: endDate ${effective.endDate} not found`;
      else if (effective.venue && !venueAppearsInText(f.text, effective.venue)) fail = `official-venue-mismatch: ${effective.venue}`;
      else if (!titleAppearsInText(f.text, dup.item.title) && !titleAppearsInText(f.text, cand.title)) fail = `official-title-mismatch: ${cand.title}`;
      if (fail) return unver(cand, `会期変更の裏取り失敗: ${fail}`);
      const next = applyUpdate(dup.item, effective, today);
      if (next.startDate > next.endDate) return unver(cand, `会期変更の裏取り失敗: start-after-end（部分適用で ${next.startDate} > ${next.endDate}）`);
      items = items.map((i) => (i.id === dup.item.id ? next : i));
      protect.add(dup.item.id);
      updated.push({ id: dup.item.id, title: dup.item.title, patch: effective });
      return;
    }

    const score = effectiveScore(cand, o);
    if (!isIntake(cand) && score < o.addThreshold) return reject(cand, "below-threshold", String(score));
    // 必須 string（監査で FAIL になる空値）が欠ける候補は追加せず unverified（理由つき）
    // ownerIntake では city が空でも可（監査の必須項目なので item 側で都道府県名を入れ、表示側が「東京都 東京都」を出さない）。matchReason の既定値は投稿者確認の経路だけ
    const missing = ["city", "matchReason"].filter((k) => !(collect && (k === "city" || k === "matchReason")) && !String(cand[k] || "").trim());
    if (missing.length) return fail("unver", `required-field-missing: ${missing.join(",")}`);
    const exempt = cand.collectAll || cand.origin === "intake";
    if (!exempt && capped >= o.maxAdd) return reject(cand, "daily-cap");

    let v = tabUrl ? await verifyTabPage(cand, tabUrl, deps) : await verifyOfficialPage(cand, deps, { detectEmpty: trustedIntake });
    // 公式ページの「取得失敗」（403 等）に限り、投稿の TAB ページで照合して救済する。会期・会場・展示名の不一致は救済しない
    if (!v.ok && !tabUrl && tabCandidate && OFFICIAL_UNREACHABLE_RE.test(v.reason)) {
      const t = await verifyTabPage(cand, tabCandidate, deps);
      if (t.ok) { tabUrl = tabCandidate; v = t; }
      else v = { ok: false, reason: `official-unreachable-tab-failed: ${v.reason} / ${t.reason}` };
    }
    if (!v.ok) return fail("unver", v.reason);

    const id = buildExhibitionId({ startDate: cand.startDate, venue: cand.slugVenue || cand.venue, title: cand.slugTitle || cand.title }, taken);
    let thumbnail = `/thumbnails/exhibition/${id}.jpg`;
    if (!o.dryRun) {
      // TAB 確認の展示は TAB ページをサムネ取得元にする（officialUrl として渡す＝既存の og:image/img 取得ロジックの延長）
      thumbnail = await deps.saveThumb(id, tabUrl ? { ...cand, officialUrl: tabUrl } : cand);
      if (collect && (typeof thumbnail !== "string" || !thumbnail.trim())) {
        // 照合が通ったのでサムネだけ他の取得元（記事・投稿URL）で試す。公式扱いのまま格下げしない
        thumbnail = await trySaveThumbElsewhere(id, cand, [cand.officialUrl, tabUrl]);
        if (!thumbnail) { pending.push({ ...cand, pendingReason: "thumbnail-unavailable", at: deps.now() }); return; }
      }
      if (typeof thumbnail !== "string" || !thumbnail.trim()) return fail("reject", "thumbnail-unavailable", cand.thumbnailSource || tabUrl || cand.officialUrl);
    }

    const item = {
      id,
      slug: id,
      title: cand.title.trim(),
      artists: cand.artists,
      venue: cand.venue.trim(),
      venueType: VENUE_TYPES.includes(cand.venueType) ? cand.venueType : "other",
      prefecture,
      city: cand.city.trim() || (collect ? prefecture : ""),
      startDate: cand.startDate,
      endDate: cand.endDate,
      status: computeStatus(cand.startDate, cand.endDate, today),
      admission: cand.admission.trim() || "UNKNOWN",
      tags: cand.tags.filter((t) => vocab.has(t)),
      score,
      // ownerIntake では city と同じく item 側で既定値（照合は飛ばさない。公式で照合できれば公式扱い）
      matchReason: cand.matchReason.trim() || (collect ? OWNER_MATCH_REASON : ""),
      sources: buildSources(cand, tabUrl),
      link: tabUrl || cand.officialUrl,
      ...(tabUrl ? { verifiedVia: VERIFIED_VIA_TAB } : {}),
      thumbnail,
      addedAt: deps.now(),
      origin: cand.origin === "intake" ? "intake" : "auto",
      ...(cand.origin === "intake" && cand.intakeUrl ? { intakeUrl: cand.intakeUrl } : {}),
      highlight: score >= o.highlightThreshold,
      // 自動発見で userPick 加点によって初めて閾値を越えた展示の印（tuneup が印付きごみ箱率を見る）
      ...(userPickBoostOf(cand) > 0 && score >= o.addThreshold && score - userPickBoostOf(cand) < o.addThreshold ? { boostedBy: "userPick" } : {}),
    };
    if (isIntake(cand) && rawScore(cand) < o.addThreshold && !(cand.excludeCategory && cand.excludeCategory !== "none")) {
      userPicks.push({
        title: item.title, venue: item.venue, tags: item.tags,
        why: cleanWhy(cand.pickWhy) || cleanWhy(item.matchReason), addedAt: item.addedAt,
      });
    }
    taken.add(id);
    protect.add(id);
    items = [item, ...items];
    added.push(item);
    if (!exempt) capped++;
  };

  // ── ownerIntake: 公式照合・TAB 救済に失敗した投稿の最終手段（再調査1回 → 投稿者確認で追加 / 会期未発表は保留） ──
  const pendingTitleOf = (c) => c.pendingTitle || c.title;
  const pushPending = (c, reason) => pending.push({ ...c, pendingTitle: pendingTitleOf(c), pendingReason: reason, at: deps.now() });

  const ownerFallback = async (cand, why) => {
    if (!isValidYmd(cand.startDate) || !isValidYmd(cand.endDate) || cand.startDate > cand.endDate) {
      // 会期が実在の暦日で取れない＝推測で埋めず保留（日次ジョブで再調査）
      pushPending(cand, why.reason);
      return;
    }
    const prefecture = normalizePrefecture(cand.prefecture);
    if (!prefecture) return unver(cand, "invalid-prefecture（都道府県を特定できず追加できません）");
    const dupCand = isTabEventUrl(cand.intakeUrl) ? { ...cand, sources: [...(cand.sources || []), { url: cand.intakeUrl }] } : cand;
    const dup = findDuplicateIntake(items, dupCand);
    if (dup) { skipped.push({ title: cand.title, reason: "duplicate", existingId: dup.item.id }); return; }

    // 確認元: 実際に取得して 200 だった URL だけ（公式 > TAB > 記事/一覧）。投稿URLは必ず kind:"social" で入れる（監査が要求）
    const postKey = normLink(cand.intakeUrl);
    const others = [];
    const addOther = async (name, url, kind) => {
      if (!isFetchableSource(url, cand.intakeUrl) || others.some((s) => normLink(s.url) === normLink(url))) return;
      if (!(await probe(url)).ok) return;
      others.push({ name, url, kind });
    };
    const extra = (cand.sources || []).filter((s) => s && isHttpUrl(s.url));
    if (isSafeOfficialUrl(cand.officialUrl)) await addOther((typeof cand.officialName === "string" && cand.officialName) || "公式サイト（未照合）", cand.officialUrl, "listing");
    for (const s of [...extra, { url: cand.officialUrl }]) if (isTabEventUrl(s.url)) await addOther(TAB_NAME, s.url, "listing");
    for (const s of extra) {
      if (s.kind === "social") continue;
      let host = "";
      try { host = new URL(s.url).hostname; } catch { continue; }
      await addOther((typeof s.name === "string" && s.name) || host, s.url, s.kind === "news" ? "news" : "listing");
    }
    const own = [...others];
    if (postKey) own.push({ name: "ユーザー投稿", url: cand.intakeUrl, kind: "social" });
    for (const s of extra) {
      if (s.kind === "social" && normLink(s.url) && !own.some((x) => normLink(x.url) === normLink(s.url))) own.push({ name: (typeof s.name === "string" && s.name) || "SNS", url: s.url, kind: "social" });
    }
    if (!own.length) return unver(cand, "確認元URLなし（投稿URLを特定できません）");

    // link は既存の全展示と重複させない（監査 DUPLICATE LINK）。同じ投稿の2件目以降は自分固有の URL を使い、無ければ追加しない
    const usedLinks = new Set(items.map((i) => normLink(i.link)));
    const linkSrc = own.find((s) => !usedLinks.has(normLink(s.url)));
    if (!linkSrc) { pushPending(cand, "link-collision"); return; } // 固有の確認元（公式・TAB・記事のURL）が見つかるまで保留（日次で再調査）
    const link = linkSrc.url;
    const sources = [linkSrc, ...own.filter((s) => s !== linkSrc)];

    const id = buildExhibitionId({ startDate: cand.startDate, venue: cand.slugVenue || cand.venue, title: cand.slugTitle || cand.title }, taken);
    let thumbnail = `/thumbnails/exhibition/${id}.jpg`;
    if (!o.dryRun) {
      thumbnail = await trySaveThumbElsewhere(id, cand, own.map((s) => s.url));
      if (!thumbnail) { pushPending(cand, "thumbnail-unavailable"); return; }
    }
    const score = effectiveScore(cand, o);
    const item = {
      id,
      slug: id,
      title: cand.title.trim(),
      artists: cand.artists,
      venue: cand.venue.trim(),
      venueType: VENUE_TYPES.includes(cand.venueType) ? cand.venueType : "other",
      prefecture,
      city: cand.city.trim() || prefecture,
      startDate: cand.startDate,
      endDate: cand.endDate,
      status: computeStatus(cand.startDate, cand.endDate, today),
      admission: cand.admission.trim() || "UNKNOWN",
      tags: cand.tags.filter((t) => vocab.has(t)),
      score,
      matchReason: cand.matchReason.trim() || OWNER_MATCH_REASON,
      sources,
      link,
      verifiedVia: VERIFIED_VIA_OWNER,
      thumbnail,
      addedAt: deps.now(),
      origin: "intake",
      intakeUrl: cand.intakeUrl,
      highlight: score >= o.highlightThreshold,
    };
    if (rawScore(cand) < o.addThreshold && !(cand.excludeCategory && cand.excludeCategory !== "none")) {
      userPicks.push({ title: item.title, venue: item.venue, tags: item.tags, why: cleanWhy(cand.pickWhy) || cleanWhy(item.matchReason), addedAt: item.addedAt });
    }
    taken.add(id);
    protect.add(id);
    items = [item, ...items];
    added.push(item);
  };

  /**
   * 再調査(LLM)の返答のうち、実際に取得したページ(200)で確認できた項目だけを元の候補に重ねる。
   * 題名・会場は dateAppearsInText/venueAppearsInText/titleAppearsInText が通ったものだけ。日付は開始・終了の組が同じページで確認できたときだけ。
   * 確認できない項目は元の投稿由来の値のまま。取得できなかった URL は officialUrl にも sources にも入れない。
   */
  const verifyRevision = async (cand, rev) => {
    const urls = [];
    for (const u of [rev.officialUrl, ...(Array.isArray(rev.sources) ? rev.sources.map((s) => s?.url) : [])]) {
      if (isFetchableSource(u, cand.intakeUrl) && !urls.includes(u)) urls.push(u);
    }
    const pages = [];
    for (const u of urls.slice(0, 5)) {
      const p = await probe(u);
      if (p.ok) pages.push({ url: u, text: p.text });
    }
    if (!pages.length) return cand;
    const anyText = (fn) => pages.some((p) => fn(p.text));
    const str = (v) => (typeof v === "string" ? v.trim() : "");
    const next = { ...cand };
    if (pages.some((p) => p.url === rev.officialUrl)) {
      next.officialUrl = rev.officialUrl;
      if (str(rev.officialName)) next.officialName = str(rev.officialName);
    }
    if (str(rev.venue) && anyText((t) => venueAppearsInText(t, rev.venue))) next.venue = str(rev.venue);
    // 題名・日付: 会場の日程ページのように複数の展覧会が並ぶページでは、別の展覧会の題名・日付に化けないようにする（R1）。
    //   - 元の題名と再調査の題名が同じページに並んでいる（=複数展が並ぶ）ページは、題名・日付の根拠にしない
    //   - 日付は、そのページに「採用する題名」または「採用する会場」も出ているときだけ採用する
    //   - 題名の差し替えは、元の題名がそのページに無く、かつ採用する日付がそのページで確認できたときだけ
    const s = isValidYmd(rev.startDate) ? rev.startDate : cand.startDate;
    const e = isValidYmd(rev.endDate) ? rev.endDate : cand.endDate;
    const revTitle = str(rev.title);
    const sameTitle = !revTitle || normKey(revTitle) === normKey(cand.title);
    for (const p of pages) {
      const origOn = titleAppearsInText(p.text, cand.title);
      const revOn = !!revTitle && titleAppearsInText(p.text, revTitle);
      if (!sameTitle && origOn && revOn) continue; // 複数展が並ぶページ
      const dateOk = isValidYmd(s) && isValidYmd(e) && s <= e && dateAppearsInText(p.text, s) && (dateAppearsInText(p.text, e) || rangeEndAppearsInText(p.text, s, e));
      const adoptedTitleOn = sameTitle ? origOn : revOn;
      const venueOn = venueAppearsInText(p.text, next.venue);
      if (!sameTitle && revOn && !origOn && dateOk) next.title = revTitle;
      if (dateOk && (adoptedTitleOn || venueOn) && (s !== cand.startDate || e !== cand.endDate)) {
        next.startDate = s;
        next.endDate = e;
      }
      if (next.title === revTitle || next.startDate === s) break;
    }
    const pref = normalizePrefecture(rev.prefecture);
    if (pref && anyText((t) => t.includes(pref))) next.prefecture = pref;
    if (str(rev.city) && anyText((t) => t.includes(str(rev.city)))) next.city = str(rev.city);
    if (VENUE_TYPES.includes(rev.venueType)) next.venueType = rev.venueType;
    if (str(rev.admission) && anyText((t) => t.includes(str(rev.admission)))) next.admission = str(rev.admission);
    if (Array.isArray(rev.artists)) {
      const names = rev.artists.filter((a) => typeof a === "string" && a.trim() && anyText((t) => t.includes(a.trim()))).map((a) => a.trim());
      if (names.length) next.artists = names;
    }
    for (const k of ["slugTitle", "slugVenue"]) if (str(rev[k])) next[k] = str(rev[k]);
    if (isPublicHttpUrl(rev.thumbnailSource)) next.thumbnailSource = rev.thumbnailSource;
    const known = new Set((cand.sources || []).map((x) => normLink(x.url)));
    const more = (Array.isArray(rev.sources) ? rev.sources : []).filter((x) => x && pages.some((p) => p.url === x.url) && !known.has(normLink(x.url)) && x.url !== rev.officialUrl);
    next.sources = [...(cand.sources || []), ...more.map((x) => ({ name: str(x.name), url: x.url, kind: x.kind === "news" ? "news" : "listing" }))];
    return sanitizeCandidate({ ...next, origin: cand.origin, intakeUrl: cand.intakeUrl });
  };

  const handleOwner = async (cand0) => {
    let cand = { ...cand0, pendingTitle: pendingTitleOf(cand0) }; // 保留キーは元の題名で固定（再調査で題名が変わっても保留から落とさない）
    let why;
    try { return await handle(cand, true); } catch (e) { if (!(e instanceof SoftFail)) throw e; why = e; }
    if (typeof deps.reinvestigate === "function") {
      let rev = null;
      try { rev = await deps.reinvestigate(cand, why.reason); } catch (e) { if (e?.name === "BudgetExceededError") throw e; rev = null; }
      if (rev && typeof rev === "object" && !Array.isArray(rev)) {
        cand = await verifyRevision(cand, rev);
        try { return await handle(cand, true); } catch (e) { if (!(e instanceof SoftFail)) throw e; why = e; }
      }
    }
    return ownerFallback(cand, why);
  };

  for (const cand of ordered) {
    try {
      if (isOwnerCand(cand)) await handleOwner(cand);
      else await handle(cand);
    } catch (e) {
      if (e?.name === "BudgetExceededError") throw e; // 予算超過は握りつぶさずジョブごと止める
      rejected.push({ title: cand.title || "(no title)", reason: "candidate-error", detail: String(e?.message || e).slice(0, 200), link: cand.officialUrl || "", intakeUrl: cand.intakeUrl, ...(cand.pendingTitle ? { pendingTitle: cand.pendingTitle } : {}) });
    }
  }

  return { data: { ...data, statusAsOf: today, items }, added, updated, unverified, rejected, skipped, userPicks, pending };
}
