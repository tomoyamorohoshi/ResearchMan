/**
 * サムネイル画像をローカルに保存するユーティリティ
 * 外部URLへの依存をなくし、/public/thumbnails/ に永続保存する
 */
import https from "https";
import http from "http";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import { execFile } from "child_process";
import { promisify } from "util";
import sharp from "sharp";
import { ensureSmThumb } from "./lib/thumb-sm.mjs";
import { renderPageImages } from "./lib/render-page.mjs";
import { isFetchForbidden, isImageUseForbidden, isRedirectHostForbidden, classifySource } from "./lib/image-source-policy.mjs";
import {
  MIN_THUMB_BYTES,
  normalizeAndEnforceMinBytes,
  hashThumbnailBuffer,
  createThumbnailDuplicateGuard,
} from "./lib/thumbnail-constraints.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const THUMBNAILS_DIR = path.join(__dirname, "../public/thumbnails");
const THUMBNAILS_SM_DIR = path.join(__dirname, "../public/thumbnails-sm"); // 一覧用縮小版（保存と同時に作る）

// ── サムネイル重複ガード（2026-08-07 サムネイル重複ロールバック障害の再発防止） ──
// 同一プロセス内の複数回のsaveThumbnail呼び出しをまたいで状態を保持する
// （同一ジョブ内の新規事例同士の重複を検出するため）。モジュールスコープで遅延初期化する。
let _thumbnailDuplicateGuard = null;
function getThumbnailDuplicateGuard() {
  if (!_thumbnailDuplicateGuard) _thumbnailDuplicateGuard = createThumbnailDuplicateGuard();
  return _thumbnailDuplicateGuard;
}
/**
 * 重複ガードを明示的に再初期化する（テスト用途に限らず、Studioサーバーのような長時間
 * 稼働プロセスがジョブ開始ごとに「そのジョブ開始時点のcases.jsonを正とするガード」へ
 * 作り直す用途にも使える）。
 * @param {{casesJsonPath?: string, publicDir?: string}} [options] loadExistingThumbnailHashesにそのまま渡す
 */
export function resetThumbnailDuplicateGuardForTest(options) {
  _thumbnailDuplicateGuard = createThumbnailDuplicateGuard(options);
  return _thumbnailDuplicateGuard;
}

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// ── curlフォールバック共通ヘルパー ────────────────────────────
// lbbonline.com / adweek.com 等のCloudflareがTLSフィンガープリント判定でNodeの
// http/httpsクライアントにだけ403チャレンジページ（"Just a moment..."）を返し、
// 同一UAでもcurlは200で通ることを実証済み（2026-07-19）。Node直接取得が失敗
// （エラー・非200・チャレンジ検知）した場合、Windows標準のcurl.exeで再取得する。
const execFileAsync = promisify(execFile);
const CURL_MAX_TIME_SEC = 15; // curl自体のタイムアウト
const CURL_KILL_TIMEOUT_MS = 20000; // execFileプロセスのkill猶予（--max-timeより少し長め）
const OG_HTML_TRUNCATE_BYTES = 60000; // 60KB超は打ち切る（Node直接経路と同じ方針）

const CURL_MAX_HOPS = 5;
const CURL_MARK = "@@RM-CURL@@";
/**
 * curl を -L 無しで1ホップずつ実行し、各ホップの宛先を BLOCKED/UNCONFIRMED/YouTube と照合してから辿る
 * （curl -L は禁止ホストへのリダイレクトを素通しするため）。初回URLも検査する。禁止なら null。
 * 本文の後ろに -w で "<status> <redirect_url>" を付けさせ、末尾から分離する。
 */
export async function curlGuarded(url, encoding, maxBuffer) {
  let cur = url;
  for (let hop = 0; hop <= CURL_MAX_HOPS; hop++) {
    if (isImageUseForbidden(cur) || (cur !== url && isRedirectHostForbidden(cur))) { console.log(`[image-policy] CURL-REJECT ${cur}`); return null; }
    const { stdout } = await execFileAsync(
      "curl",
      ["-sS", "--max-time", String(CURL_MAX_TIME_SEC), "-A", UA, "-w", `
${CURL_MARK}%{http_code} %{redirect_url}`, cur],
      { encoding: "buffer", maxBuffer, timeout: CURL_KILL_TIMEOUT_MS }
    );
    const at = stdout.lastIndexOf(CURL_MARK);
    if (at < 0) return null;
    const body = stdout.subarray(0, Math.max(0, at - 1));
    const [code, ...rest] = stdout.subarray(at + CURL_MARK.length).toString("utf-8").trim().split(" ");
    const redirect = rest.join(" ").trim();
    if (/^30[12378]$/.test(code) && redirect) { cur = new URL(redirect, cur).toString(); continue; }
    return encoding === "buffer" ? body : body.toString("utf-8");
  }
  return null;
}

async function curlFetchText(url) {
  try {
    return (await curlGuarded(url, "utf-8", 1024 * 1024 * 5)) || null;
  } catch (e) {
    console.log(`[curl-fallback] curl失敗(html) ${url}: ${(e.message || "").slice(0, 150)}`);
    return null;
  }
}

async function curlFetchBuffer(url) {
  try {
    const buf = await curlGuarded(url, "buffer", 1024 * 1024 * 20);
    return buf && buf.length > 0 ? buf : null;
  } catch (e) {
    console.log(`[curl-fallback] curl失敗(image) ${url}: ${(e.message || "").slice(0, 150)}`);
    return null;
  }
}

// テスト用に差し替え可能なネットワーク依存（本番は既定の実装をそのまま使う）。
// ESM名前付きエクスポートは外部から再代入できないため、テストで差し替えたい境界の
// 関数だけをこのオブジェクト経由で呼び出す（2026-07-27 adversarial-review対応）。
export const _deps = {
  fetchImage,
  fetchOgImagePage,
  curlFetchText,
  renderPageImages,
};

/**
 * ステータス/本文からCloudflare等のチャレンジページかどうかを判定する。
 * 403やその他の異常ステータス、または本文に "Just a moment" / cf-chl 等の
 * チャレンジマーカーを含む場合はチャレンジ扱い（curlフォールバック対象）にする。
 */
export function isChallengeResponse(status, html) {
  if (typeof status === "number" && status >= 400) return true;
  const body = html || "";
  return /just a moment/i.test(body) || /cf-chl|cf_chl|challenge-platform|cf-browser-verification/i.test(body);
}

/** HTML本文からog:image（無ければtwitter:image）のURLを抽出する。無ければnull。 */
export function extractOgImage(html) {
  const body = html || "";
  const m =
    body.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
    body.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i) ||
    body.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i);
  // og:image URLはHTMLエスケープされていることがある（&amp; → &）
  const img = m?.[1]?.replace(/&amp;/g, "&");
  return img && img.startsWith("http") ? img : null;
}

// ── <img>タグ フォールバック抽出（og:image/twitter:image不在サイト対策） ──
// Prix Ars Electronica（archive.aec.at）等、ogメタタグを一切持たないページが実在する。
// ページ本文の<img>タグから候補を抽出し、誤サムネ根絶の除外フィルタを通した上位数件を
// 既存のダウンロード保存経路（saveThumbnail）で順に試す（2026-07-27）。
const IMG_TAG_RE = /<img\b[^>]*>/gi;
const IMG_SRC_ATTR_RE = /\bsrc\s*=\s*["']([^"']+)["']/i;
const IMG_CLASS_ATTR_RE = /\bclass\s*=\s*["']([^"']+)["']/i;
// トラッキングピクセル/装飾用画像とみなして除外するsrcパターン
const IMG_EXCLUDE_SRC_RE = /logo|icon|sprite|pixel|spacer|avatar|emoji/i;
// width="1" / height="1"（1x1トラッカー）を除外。data-width="1" 等の別属性への
// 誤マッチを避けるため、属性名の直前が空白/タグ先頭であることを要求する
// （\bだと "data-width" の "width" にも一致してしまう。2026-07-27 review指摘E対応）
const IMG_TRACKER_DIM_RE = /(?:^|\s)(?:width|height)\s*=\s*["']?0*1["']?(?:px)?(?=[\s/>]|$)/i;
// classに"media"/"main"を含むかの単純な部分一致（単語境界だと post-media__img /
// mainContent 等の実サイトで多用されるクラス名に一致しないため。2026-07-27 review指摘D対応）
const IMG_PRIORITY_CLASS_RE = /media|main/i;
const IMG_FALLBACK_MAX_CANDIDATES = 5;

/**
 * HTML本文の<img>タグから、フォールバックサムネイル候補の絶対URLを抽出する。
 * 誤サムネ根絶のため .svg / data:URI / logo・icon・sprite・pixel・spacer・avatar・emoji
 * を含むもの / 1x1トラッカーを除外し、class に media/main を含むものを優先する。
 * 除外フィルタ通過後の出現順（class一致は先頭に寄せる）で上位5件まで返す。
 */
export function extractImgFallbackCandidates(html, pageUrl, limit = IMG_FALLBACK_MAX_CANDIDATES) {
  const body = html || "";
  const tags = body.match(IMG_TAG_RE) || [];
  const prioritized = [];
  const rest = [];
  const seen = new Set();

  for (const tag of tags) {
    if (IMG_TRACKER_DIM_RE.test(tag)) continue;

    const srcMatch = tag.match(IMG_SRC_ATTR_RE);
    if (!srcMatch) continue;
    const src = srcMatch[1].replace(/&amp;/g, "&").trim();
    if (!src || src.startsWith("data:")) continue;
    if (/\.svg(?:[?#]|$)/i.test(src)) continue;
    if (IMG_EXCLUDE_SRC_RE.test(src)) continue;

    let absolute;
    try {
      absolute = new URL(src, pageUrl).toString();
    } catch {
      continue;
    }
    if (!absolute.startsWith("http")) continue;
    if (seen.has(absolute)) continue;
    seen.add(absolute);

    const classMatch = tag.match(IMG_CLASS_ATTR_RE);
    if (classMatch && IMG_PRIORITY_CLASS_RE.test(classMatch[1])) {
      prioritized.push(absolute);
    } else {
      rest.push(absolute);
    }
  }

  return [...prioritized, ...rest].slice(0, limit);
}

/** URLから画像をダウンロードしてバッファで返す（Node直接取得のみ。redirects追跡込み）。 */
function fetchImageNode(url, redirects = 4) {
  return new Promise((resolve) => {
    if (!url || !url.startsWith("http")) return resolve(null);
    let settled = false;
    const settle = (v) => { if (settled) return; settled = true; resolve(v); };
    const mod = url.startsWith("https") ? https : http;
    // 2026-08-12: url が "https://" のみ等の不正な文字列だと mod.get() は非同期エラーではなく
    // 同期的に TypeError [ERR_INVALID_URL] を投げる（Node内部でnew URL(url)を呼ぶため）。
    // startsWith("http")だけでは弾けない不正値がcase-collector（LLM）のJSON出力から
    // そのまま渡ってくることがあり、この関数の「失敗時はnullで解決する」契約を破って
    // 呼び出し元（Studioのサムネイル取得ループ）ごとジョブを全損させた実績があるため、
    // 他の失敗経路（req.on("error")等）と同様にnullへ正規化する。
    let req;
    try {
      req = mod.get(url, { headers: { "User-Agent": UA } }, (res) => {
        // 301/302に加え303/307/308も追跡する（CDNは307/308を常用する）
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
          res.resume();
          const next = new URL(res.headers.location, url).toString();
          if (isRedirectHostForbidden(next)) { console.log(`[image-policy] REDIRECT-REJECT ${next}`); settle(null); req.destroy(); return; }
          settle(fetchImageNode(next, redirects - 1));
          req.destroy();
          return;
        }
        if (res.statusCode !== 200) { res.resume(); return settle(null); }
        const ct = res.headers["content-type"] || "";
        if (!ct.startsWith("image/")) { res.resume(); return settle(null); }
        const chunks = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => settle(Buffer.concat(chunks)));
        // 接続が途中で切れてもPromiseを必ず解決する（未解決awaitでプロセスが静かに死ぬのを防ぐ）。
        // 画像は部分受信だと壊れたファイルになるため、end以外は必ずnullで確定する
        res.on("close", () => settle(null));
        res.on("error", () => settle(null));
      });
    } catch {
      return settle(null);
    }
    req.on("error", () => settle(null));
    req.setTimeout(10000, () => { settle(null); req.destroy(); });
  });
}

/**
 * URLから画像をダウンロードしてバッファで返す（tech系スクリプトも共用）。
 * Node直接取得が失敗した場合はcurlサブプロセスでフォールバックする（シグネチャ不変）。
 */
export async function fetchImage(url, redirects = 4) {
  if (!url || !url.startsWith("http")) return null;
  const direct = await fetchImageNode(url, redirects);
  if (direct) return direct;
  const buf = await curlFetchBuffer(url);
  if (buf && buf.length > 0) {
    console.log(`[curl-fallback] image OK ${url}`);
    return buf;
  }
  return null;
}

/**
 * バッファが実際にデコード可能な画像かどうかを検証する（sharpでメタデータ取得を試みる）。
 * normalizeThumbnailBuffer はデコード失敗時に元のバッファをそのまま返す（＝失敗を外部から
 * 判別できない）ため、採用可否の判定にはこの専用チェックを使う
 * （2026-07-27 review指摘A: 404 HTML等がそのまま.jpgとして保存される問題への対応）。
 */
async function isDecodableImage(buf) {
  try {
    const meta = await sharp(buf).metadata();
    return Boolean(meta && meta.format);
  } catch {
    return false;
  }
}

/**
 * 指定URLの画像をダウンロードして /public/thumbnails/{id}.jpg に保存
 * @param {number} [minBytes=MIN_THUMB_BYTES] 最小許容バイト数（imgタグフォールバック候補では
 *   誤検出（アイコン等の小画像）を弾くためより高い閾値を指定できる）。正規化前・正規化後の
 *   両方のバッファに対して同じ閾値を適用する（2026-08-07: 正規化後のみ閾値未満へ縮小した
 *   画像が保存されていた障害への対応。詳細は lib/thumbnail-constraints.mjs 参照）
 * @param {boolean} [requireDecodable=false] trueの場合、バッファが実際にデコード可能な
 *   画像であることを検証してから保存する（imgタグフォールバック候補向け。og:image経路は
 *   従来通りfalseのまま＝挙動を変えない）
 * @returns ローカルパス "/thumbnails/{id}.jpg" or null
 */
export async function saveThumbnail(id, sourceUrl, minBytes = MIN_THUMB_BYTES, requireDecodable = false) {
  if (!sourceUrl || sourceUrl.includes("picsum")) return null;
  // 画像ソースポリシー: 規約/robotsで禁止・未確認のホスト、およびYouTube(保存禁止=ホットリンク表示のみ)は保存しない
  if (isImageUseForbidden(sourceUrl)) {
    console.log(`[image-policy] REJECT ${id} <- ${sourceUrl}`);
    return null;
  }

  await fs.mkdir(THUMBNAILS_DIR, { recursive: true });

  // 既にローカルに存在する場合はスキップ
  const localPath = path.join(THUMBNAILS_DIR, `${id}.jpg`);
  try {
    await fs.access(localPath);
    return `/thumbnails/${id}.jpg`; // 既存ファイルをそのまま使用
  } catch {}

  const buf = await _deps.fetchImage(sourceUrl);
  if (!buf || buf.length < minBytes) return null; // 小さすぎる画像は除外
  if (requireDecodable && !(await isDecodableImage(buf))) return null; // デコード不能（404 HTML等）は除外

  // 直接配信(images.unoptimized)前提の正規化: 幅上限・JPEG化・メタデータ除去。
  // 正規化後のサイズも minBytes で再検査し、閾値未満へ縮小した場合は不採用にする
  // （正規化前バッファの検査だけでは、再エンコードで縮んだ結果を弾けなかった）。
  const normalized = await normalizeAndEnforceMinBytes(buf, minBytes);
  if (!normalized) return null;

  // 重複ガード: 監査(audit-thumbnails.mjs)と同一基準（md5）で、既存サムネイルまたは
  // 同一プロセス内で既に保存した別caseのサムネイルと同一バイト列なら書き込まず不採用にする。
  const hash = hashThumbnailBuffer(normalized);
  const guard = getThumbnailDuplicateGuard();
  if (guard.isDuplicate(hash)) {
    console.log(`[dup-guard] REJECT ${id} <- ${sourceUrl} (dup of existing hash)`);
    return null;
  }

  await fs.writeFile(localPath, normalized);
  guard.remember(hash);
  await ensureSmThumb(localPath, THUMBNAILS_SM_DIR); // 失敗しても保存は成功扱い（例外を出さない）
  return `/thumbnails/${id}.jpg`;
}

// imgタグフォールバック候補の最小許容バイト数（10KB未満は装飾用の小画像とみなし不採用）
const IMG_FALLBACK_MIN_BYTES = 10 * 1024;

/**
 * og:image を記事URLから取得してローカル保存。
 * og:image/twitter:imageが無い、またはそのURLでの保存に失敗した場合は
 * ページ本文の<img>タグから候補を抽出するフォールバックを試みる
 * （archive.aec.at等、ogメタタグを一切持たないサイト対策。2026-07-27）。
 * ページHTMLの取得は1回のみ（fetchPageHtmlAndOgImage）で、og:image判定とimgタグ
 * フォールバック抽出の両方に同じHTMLを再利用する（review指摘C: 重複フェッチ解消）。
 */
export async function saveThumbnailFromPage(id, pageUrl, caseObj, policyOpts = {}) {
  if (!pageUrl || !pageUrl.startsWith("http")) return null;
  // 画像ソースポリシー: BLOCKEDホストは取得（fetch）自体をしない。caseObj が渡された呼び出しでは
  // 出典ページが「公式ソース」（クライアント/代理店のドメイン等）でなければ保存しない。
  // 本番の全呼び出し元は caseObj を渡す。省略は旧来互換（ブロックリストのみ適用）で、テスト/ツール用。
  if (isFetchForbidden(pageUrl)) {
    console.log(`[image-policy] BLOCKED page ${pageUrl}`);
    return null;
  }
  if (caseObj) {
    const verdict = classifySource(pageUrl, { ...caseObj, id: caseObj.id ?? id }, policyOpts);
    if (!verdict.ok) {
      console.log(`[image-policy] NOT-OFFICIAL(${verdict.reason}) ${pageUrl}`);
      return null;
    }
  }

  const { html, ogImage } = await fetchPageHtmlAndOgImage(pageUrl);
  if (ogImage) {
    const saved = await saveThumbnail(id, ogImage);
    if (saved) return saved;
  }

  const fb = await saveThumbnailFromImgFallback(id, pageUrl, html);
  if (fb) return fb;

  // 静的HTMLに画像が無い（JS描画ページ）: Playwright で描画後のDOMから候補を取り直す（opt-in）
  if (policyOpts.render) {
    for (const img of await _deps.renderPageImages(pageUrl)) {
      const saved = await saveThumbnail(id, img, IMG_FALLBACK_MIN_BYTES, true);
      if (saved) return saved;
    }
  }
  return null;
}

/** ページ本文（既取得のHTML）の<img>タグ候補を上位から順に試し、最初に保存成功したものを採用する。 */
async function saveThumbnailFromImgFallback(id, pageUrl, html) {
  if (!html) return null;

  const candidates = extractImgFallbackCandidates(html, pageUrl);
  for (const url of candidates) {
    // requireDecodable=true: デコード不能なバッファ（404 HTML等）は不採用にして次候補へ
    const saved = await saveThumbnail(id, url, IMG_FALLBACK_MIN_BYTES, true);
    if (saved) {
      console.log(`[img-fallback] OK ${url}`);
      return saved;
    }
    console.log(`[img-fallback] NG ${url}`);
  }
  return null;
}

/** 記事ページをNode直接取得し、{ status, html } を返す（redirects追跡込み）。取得不能ならnull。 */
function fetchOgImagePage(url, redirects = 3) {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (v) => { if (settled) return; settled = true; resolve(v); };
    const mod = url.startsWith("https") ? https : http;
    // 2026-08-12: url が "https://" のみ等の不正な文字列だと mod.get() は非同期エラーではなく
    // 同期的に TypeError [ERR_INVALID_URL] を投げる（Node内部でnew URL(url)を呼ぶため）。
    // pageUrlはcase-collector（LLM）のJSON出力からそのまま渡ってくることがあり、
    // この関数の「取得不能ならnullで解決する」契約を破って呼び出し元
    // （Studioのサムネイル取得ループ）ごとジョブを全損させた実績があるため、
    // 他の失敗経路（req.on("error")等）と同様にnullへ正規化する。
    let req;
    try {
      req = mod.get(url, { headers: { "User-Agent": UA } }, (res) => {
        // リダイレクト追跡（従来は3xxでhtml空→og:image取れず失敗していた）
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
          res.resume();
          const next = new URL(res.headers.location, url).toString();
          if (isRedirectHostForbidden(next)) { console.log(`[image-policy] REDIRECT-REJECT ${next}`); settle(null); req.destroy(); return; }
          settle(fetchOgImagePage(next, redirects - 1));
          req.destroy();
          return;
        }
        const status = res.statusCode;
        let html = "";
        // 60KB超で打ち切る際は必ず「先に」finishする。
        // req.destroy()はreqの'error'(ECONNRESET)を先に発火させるため、
        // 後からfinishしてもPromiseはすでにnullで解決済みになる（60KB超ページで全滅していた実バグ）
        const finish = () => settle({ status, html });
        res.on("data", (d) => { html += d; if (html.length > OG_HTML_TRUNCATE_BYTES) { finish(); req.destroy(); } });
        res.on("end", finish);
        // req.destroy() 後は end が発火しない。closeでも必ず解決する
        // （未解決awaitが残るとNodeがイベントループ枯渇で静かに終了し、呼び出し元が途中死する）
        res.on("close", finish);
        res.on("error", finish);
      });
    } catch {
      return settle(null);
    }
    // 打ち切りdestroy時はfinish済み（settled）なのでこのresolve(null)は無効化される
    req.on("error", () => settle(null));
    req.setTimeout(8000, () => { settle(null); req.destroy(); });
  });
}

/**
 * ページHTMLの取得 + og:image抽出をまとめて行う内部ヘルパー。
 * Node直接取得が失敗・非200・チャレンジ検知（403やCloudflareの"Just a moment..."等）の
 * 場合はcurlサブプロセスで再取得する（従来はステータスを無視してHTML解析していたため、
 * チャレンジページを素通しして og:image 無しと誤判定していた問題を修正）。
 * Node直接経路は60KBでストリーミングを打ち切るため、og:imageタグがそれより後方にある
 * 正規のページ（adweek.com実測: 約145KB地点）を「チャレンジではないがog:imageが無い」と
 * 誤判定してしまう。curlは打ち切りなしで全文取得するため、この場合も再取得を試みる方が
 * 実態に即している（2026-07-19 curlフォールバック実証で判明）。
 * 取得したHTML本文も返すことで、呼び出し元（imgタグフォールバック）が再フェッチせず
 * 同じHTMLから候補抽出できる（review指摘C）。副次効果として、curl全文取得はここで
 * og:image無しと判定した場合に必ず行われるため、imgタグフォールバックの候補抽出も
 * 60KB打ち切りの影響を受けない（review指摘B）。
 */
export async function fetchPageHtmlAndOgImage(url, redirects = 3) {
  const page = await _deps.fetchOgImagePage(url, redirects);
  if (page && !isChallengeResponse(page.status, page.html)) {
    const img = extractOgImage(page.html);
    if (img) return { html: page.html, ogImage: img };
  }

  const html = await _deps.curlFetchText(url);
  if (!html) {
    console.log(`[curl-fallback] og:image NG(curl取得失敗) ${url}`);
    return { html: page?.html || null, ogImage: null };
  }
  const img = extractOgImage(html);
  if (img) {
    console.log(`[curl-fallback] og:image OK ${url}`);
    return { html, ogImage: img };
  }
  console.log(`[curl-fallback] og:image NG(og:image無し) ${url}`);
  return { html, ogImage: null };
}

/**
 * og:image のURLを記事ページから取得する（シグネチャ不変。tech-thumbs.mjs等が利用）。
 */
export async function fetchOgImage(url, redirects = 3) {
  const { ogImage } = await fetchPageHtmlAndOgImage(url, redirects);
  return ogImage;
}
