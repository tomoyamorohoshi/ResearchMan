/**
 * サムネイル画像の取得元ポリシー（2026-12 規約調査に基づく）。
 *
 *  - BLOCKED_HOSTS     : 絶対に取得（fetch）しない。robots.txt が ClaudeBot を拒否 / 規約が複製・公開表示を禁止。
 *  - UNCONFIRMED_HOSTS : 規約が不許可または未確認。確認が取れるまで画像に使わない。
 *  - YouTube           : 保存しない。ytimg.com の画像は「ホットリンク表示」だけを許す（youtubeHotlinkUrl）。
 *  - 保存してよいのは「公式ソース」＝クライアント/ブランドまたはクレジット上の代理店自身のドメインのページ
 *    （または data/image-source-overrides.json で人が許可したドメイン、公式リリースと検証済みのPR配信ページ）。
 *
 * 画像のURL自体はCDN（cloudfront 等）のことが多いので、公式判定は「画像URL」ではなく「出典ページURL」に対して行い、
 * 画像URLには BLOCKED/UNCONFIRMED/YouTube の拒否判定だけをかける。
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OVERRIDES_PATH = path.join(__dirname, "../../data/image-source-overrides.json");

/** 絶対に取得しないホスト（サブドメイン含む）。 */
export const BLOCKED_HOSTS = Object.freeze([
  "lovethework.com",
  "canneslions.com",
  "adsoftheworld.com",
  "clios.com",
  "clio.com",
  "musebyclio.com",
  "musebyclios.com",
]);

/** 規約が不許可・未確認のため画像に使わないホスト。 */
export const UNCONFIRMED_HOSTS = Object.freeze([
  "campaignasia.com", // 不許可（調査済み）
  "vimeo.com", // 不許可（調査済み）
  "vimeocdn.com",
  "lbbonline.com",
  "campaignbrief.com",
  "adage.com",
  "adweek.com",
  "designboom.com",
  "socialsamosa.in",
  "socialsamosa.com",
  "brandinginasia.com",
  "dandad.org",
  "oneclub.org",
  "behance.net",
]);

/** YouTube 系（保存禁止。表示はホットリンクのみ）。 */
export const YOUTUBE_HOSTS = Object.freeze(["youtube.com", "youtu.be", "ytimg.com", "youtube-nocookie.com"]);

/** SNS・汎用プラットフォーム。ブランド名と偶然一致しても公式扱いにしない（overrideで個別許可のみ）。 */
export const GENERIC_PLATFORM_HOSTS = Object.freeze([
  "instagram.com", "facebook.com", "fb.com", "x.com", "twitter.com", "tiktok.com", "linkedin.com",
  "wikipedia.org", "medium.com", "pinterest.com", "reddit.com", "tumblr.com", "flickr.com", "google.com",
  "wixsite.com", "blogspot.com", "wordpress.com", "note.com", "github.io",
  // 画像CDN（SNS/写真共有）
  "pinimg.com", "staticflickr.com", "fbcdn.net", "cdninstagram.com", "twimg.com", "media.tumblr.com",
]);

/** 業界メディア（公式ではない転載元）。UNCONFIRMED_HOSTS に無いもの。--manual と redirect 追跡で拒否する。 */
export const TRADE_MEDIA_HOSTS = Object.freeze(["thedrum.com", "campaignlive.com", "campaignlive.co.uk", "shots.net", "creativereview.co.uk", "creativity-online.com",
  "marketing-interactive.com", "mumbrella.com.au", "ispot.tv", "brandchannel.com", "ads-of-the-world.com", "contagious.com", "warc.com", "ad-mkt-review.com", "adforum.com"]);

/** PR配信サイト。発行元がクライアント/代理店だと検証できたときだけ公式リリース扱い。 */
export const PRESS_WIRE_HOSTS = Object.freeze([
  "prtimes.jp", "prnewswire.com", "businesswire.com", "globenewswire.com", "newswire.com", "kyodonewsprwire.jp",
  "atpress.ne.jp", "dreamnews.jp", "eurekalert.org", "einpresswire.com", "accesswire.com",
]);

export function hostOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** host が list のいずれか（またはそのサブドメイン）か。 */
export function hostInList(host, list) {
  if (!host) return false;
  return list.some((d) => host === d || host.endsWith(`.${d}`));
}

export const isBlockedHost = (url) => hostInList(hostOf(url), BLOCKED_HOSTS);
export const isUnconfirmedHost = (url) => hostInList(hostOf(url), UNCONFIRMED_HOSTS);
export const isYouTubeHost = (url) => hostInList(hostOf(url), YOUTUBE_HOSTS);

/** 取得そのものが禁止か（BLOCKED のみ）。 */
export const isFetchForbidden = (url) => isBlockedHost(url);
/** 画像ソースとして使用禁止か（BLOCKED / UNCONFIRMED / YouTube）。 */
export function isImageUseForbidden(url) {
  const h = hostOf(url);
  return hostInList(h, BLOCKED_HOSTS) || hostInList(h, UNCONFIRMED_HOSTS) || hostInList(h, YOUTUBE_HOSTS);
}

/** redirect 追跡の途中/最終ホストとして拒否するか（使用禁止 + SNS/汎用プラットフォーム + 業界メディア）。 */
export function isRedirectHostForbidden(url) {
  const h = hostOf(url);
  return isImageUseForbidden(url) || hostInList(h, GENERIC_PLATFORM_HOSTS) || hostInList(h, TRADE_MEDIA_HOSTS);
}

/** YouTube サムネは保存せずこのURLをそのまま表示に使う（hqdefault は全動画に存在する）。 */
export function youtubeHotlinkUrl(videoId) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId || "")) return null;
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}
export function isYouTubeHotlink(thumbnail, videoId) {
  return Boolean(videoId) && thumbnail === youtubeHotlinkUrl(videoId);
}

// ── 公式ドメイン判定 ──────────────────────────────────────
const CORP_WORDS = new Set([
  "inc", "co", "ltd", "llc", "corp", "corporation", "company", "group", "the", "and", "gmbh", "plc", "sa", "ag",
  "kk", "holdings", "limited", "agency", "worldwide", "global",
]);

/** 表示名 → ドメイン照合用トークン（英数のみ小文字）。"A / B", "A × B", "A & B" は分割。 */
export function nameTokens(name) {
  if (!name || typeof name !== "string") return [];
  const out = new Set();
  for (const part of name.split(/\s*(?:\/|,|;|&|＆|×|\+|\bx\b|\band\b|\bfor\b|\bby\b|\bwith\b)\s*/i)) {
    const words = part
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w && !CORP_WORDS.has(w));
    if (!words.length) continue;
    const joined = words.join("");
    if (joined.length >= 3) out.add(joined);
    if (words[0].length >= 5) out.add(words[0]); // "Heinz Canada" → heinz
  }
  return [...out];
}

/** host の登録可能ラベル候補（TLD側を除いた各ラベル）。例 newsroom.milkbone.co.uk → [newsroom, milkbone]。 */
function hostLabels(host) {
  const labels = host.split(".");
  const tldish = new Set(["com", "co", "net", "org", "jp", "uk", "io", "ne", "or", "ac", "go", "gov", "edu", "ltd", "in", "au", "cn", "kr", "de", "fr"]);
  while (labels.length > 1 && tldish.has(labels[labels.length - 1])) labels.pop();
  return labels.map((l) => l.replace(/[^a-z0-9]/g, "")).filter(Boolean);
}

function labelMatchesToken(label, token) {
  if (label === token) return true;
  if (token.length >= 5 && label.length >= token.length && label.startsWith(token)) return true; // brandglobal 等
  if (label.length >= 5 && token.length > label.length && token.startsWith(label)) return true;
  return false;
}

let _overridesCache;
export function loadOverrides(file = OVERRIDES_PATH) {
  if (file === OVERRIDES_PATH && _overridesCache) return _overridesCache;
  let v = { byCase: {}, byName: {} };
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf-8"));
    v = { byCase: j.byCase || {}, byName: j.byName || {} };
  } catch {
    /* 無ければ空 */
  }
  if (file === OVERRIDES_PATH) _overridesCache = v;
  return v;
}

/**
 * 出典ページURLの公式性を分類する。
 * @param {string} url 出典ページURL（画像URLではない）
 * @param {{id?:string, client?:string, agency?:string}} caseObj
 * @param {{overrides?:object, verifiedPressRelease?:boolean}} [opts]
 * @returns {{ok:boolean, kind:string|null, reason:string}}
 */
export function classifySource(url, caseObj, opts = {}) {
  const host = hostOf(url);
  if (!host) return { ok: false, kind: null, reason: "invalid-url" };
  if (hostInList(host, BLOCKED_HOSTS)) return { ok: false, kind: null, reason: "blocked-host" };
  if (hostInList(host, UNCONFIRMED_HOSTS)) return { ok: false, kind: null, reason: "unconfirmed-host" };
  if (hostInList(host, YOUTUBE_HOSTS)) return { ok: false, kind: null, reason: "youtube-hotlink-only" };

  const ov = opts.overrides || loadOverrides();
  const c = caseObj || {};
  const allowedByCase = (c.id && ov.byCase?.[c.id]) || [];
  if (hostInList(host, allowedByCase)) return { ok: true, kind: "override", reason: "override-case" };
  for (const n of [c.client, c.agency]) {
    if (n && hostInList(host, ov.byName?.[n] || [])) return { ok: true, kind: "override", reason: "override-name" };
  }

  if (hostInList(host, PRESS_WIRE_HOSTS)) {
    return opts.verifiedPressRelease
      ? { ok: true, kind: "press_release", reason: "wire-verified-issuer" }
      : { ok: false, kind: null, reason: "press-wire-unverified" };
  }
  if (hostInList(host, GENERIC_PLATFORM_HOSTS)) return { ok: false, kind: null, reason: "generic-platform" };

  const labels = hostLabels(host);
  for (const [field, kind] of [["client", "brand"], ["agency", "agency"]]) {
    for (const tok of nameTokens(c[field])) {
      if (labels.some((l) => labelMatchesToken(l, tok))) return { ok: true, kind, reason: `domain-matches-${field}` };
    }
  }
  return { ok: false, kind: null, reason: "not-official" };
}

export function isOfficialSource(url, caseObj, opts = {}) {
  return classifySource(url, caseObj, opts).ok;
}
