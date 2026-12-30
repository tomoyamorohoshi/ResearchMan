/**
 * サムネイル検査は「ページが実際に参照するURL」で行う（2026-07-08 第2インシデント反映）。
 *
 * /thumbnails/*.jpg への直接アクセスは200でも、サイトが実際に使う経路（/_next/image
 * 経由のVercel画像変換等）が壊れているケースを見逃す（実際に402クォータ枯渇で全滅した
 * 実例あり）。本番ページのHTMLを取得し<img>のsrc属性を抽出、その**文字列そのまま**
 * （デコード・書き換え一切なし）をoriginに対して解決したURLにHTTP GETし、200かつ
 * content-typeがimage/*であることを確認する。
 *
 * 重要: src が `/_next/image?url=...` 形式でも、クエリのurlパラメータをデコードして
 * 下層の実ファイルへ潜ってはいけない（旧実装のバグ）。2026-07-08インシデント2の本質は
 * 「/thumbnails/*.jpg直接は200でも、ブラウザが実際にリクエストする/_next/image?url=...
 * &w=...&q=... というURLそのものが402」だった。デコードして下層を検証すると最適化
 * プロキシをバイパスしてしまい、まさに検知すべき障害を取りこぼす（フォールスネガティブ）。
 * ブラウザが解決するとおり、相対パスはoriginを前置するだけで、クエリ文字列を含め
 * 一切変更しない。
 */
import { siteAuthHeaders } from "./site-auth.mjs";
import fs from "fs";
import https from "https";
import http from "http";
import { httpGet } from "../verify-video.mjs";

const UA = "researchman-watchdog-thumbnail-check";

// ページHTML取得。verify-video.mjsのhttpGetと同じsettleパターン実装を使い回す
// （リダイレクト追跡・タイムアウト・close/errorでのsettle保証込み）。maxBytesは
// ページ全体を見る必要があるため200000程度に上げる。
export function fetchHtml(url) {
  return httpGet(url, { maxBytes: 200000, timeoutMs: 15000 });
}

// <img src="..."> を出現順に最大limit件抽出する。
export function extractImgSrcs(html, limit = 40) {
  if (!html) return [];
  const re = /<img[^>]+src="([^"]+)"/g;
  const out = [];
  let m;
  while (out.length < limit && (m = re.exec(html))) {
    out.push(m[1]);
  }
  return out;
}

// src文字列をデコード・書き換えせず、ブラウザが実際にリクエストするURLへ解決するだけ。
// /で始まる相対パス（/thumbnails/... や /_next/image?url=...&w=...&q=... のクエリ文字列
// 込みの丸ごと）はsiteOriginを前置する。絶対URL(http始まり)はそのまま返す。
// クエリの中身を覗く・decodeURIComponentする処理は一切行わない
// （それをやると/_next/image経由の障害を検知できなくなる。詳細はファイル冒頭コメント）。
export function resolveActualImageUrl(src, siteOrigin) {
  if (!src) return src;
  if (src.startsWith("/")) return new URL(src, siteOrigin).toString();
  return src;
}

// 画像URLの実在確認（status 200 かつ content-type が image/ で始まるか）。
// httpGet(verify-video.mjs)はcontent-typeを返さないため、ヘッダーを見る専用実装を持つ。
// settleパターン準拠（OPERATIONS.md §4: destroy前に必ずsettle、close/errorでも解決）。
// リダイレクト(3xx)は追跡する。
export function checkImageUrl(url, { redirects = 4, timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    if (!url || !/^https?:\/\//.test(url)) return resolve({ ok: false, status: 0, contentType: null });
    const mod = url.startsWith("https") ? https : http;
    let settled = false;
    const settle = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const req = mod.get(url, { headers: { "User-Agent": UA, ...siteAuthHeaders(url) } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        settle(checkImageUrl(next, { redirects: redirects - 1, timeoutMs }));
        req.destroy();
        return;
      }
      const contentType = res.headers["content-type"] || null;
      const ok = res.statusCode === 200 && !!contentType && contentType.startsWith("image/");
      res.resume();
      settle({ ok, status: res.statusCode, contentType });
    });
    req.on("error", () => settle({ ok: false, status: 0, contentType: null }));
    req.setTimeout(timeoutMs, () => {
      settle({ ok: false, status: 0, contentType: null });
      req.destroy();
    });
  });
}

/** 一覧ページのサムネイルとみなす src か（元画像・縮小版・Next の最適化画像）。 */
export function isPageThumbSrc(src) {
  return /\/thumbnails(-sm)?\//.test(src) || src.includes("/_next/image");
}

// pageUrl のHTMLを取得しimg srcを抽出（/thumbnails/・/thumbnails-sm/ または /_next/image を含むもののみ、
// 先頭40件程度）。先頭2件（新着優先。一覧が新着順ソート済みという前提）＋残りから
// ランダムでsampleCount未満まで補い、各々の実URLを解決してHTTP検証する。
// 失敗したものの配列を返す（空配列=全件OK）。
export async function checkThumbnailsOnPage(pageUrl, { sampleCount = 4 } = {}) {
  const siteOrigin = new URL(pageUrl).origin;
  const page = await fetchHtml(pageUrl);
  if (!page || page.status !== 200) {
    return [{ src: null, resolvedUrl: null, reason: `ページ取得失敗（status=${page?.status ?? 0}）: ${pageUrl}` }];
  }

  const allSrcs = extractImgSrcs(page.body, 200)
    .filter(isPageThumbSrc)
    .slice(0, 40);
  if (!allSrcs.length) {
    return [{ src: null, resolvedUrl: null, reason: `対象img srcが見つからない: ${pageUrl}` }];
  }

  return checkThumbnailSrcs(allSrcs, siteOrigin, { sampleCount, notFoundReason: `対象img srcが見つからない: ${pageUrl}` });
}

// src配列（新着順）を受けて検証する。先頭2件＋残りからランダムでsampleCount件まで補い、
// 各々の実URLを解決してHTTP検証する。失敗配列を返す（空配列=全件OK）。
// checkUrl はテスト用に差し替え可能（既定は checkImageUrl）。
export async function checkThumbnailSrcs(allSrcs, siteOrigin, { sampleCount = 4, checkUrl = checkImageUrl, notFoundReason = "検査対象のサムネイルsrcが0件" } = {}) {
  if (!allSrcs.length) {
    return [{ src: null, resolvedUrl: null, reason: notFoundReason }];
  }
  const head = allSrcs.slice(0, 2);
  const restPool = allSrcs.slice(2);
  const randomCount = Math.max(0, Math.min(sampleCount - head.length, restPool.length));
  const poolCopy = [...restPool];
  const randomPicks = [];
  for (let i = 0; i < randomCount; i++) {
    const idx = Math.floor(Math.random() * poolCopy.length);
    randomPicks.push(poolCopy.splice(idx, 1)[0]);
  }
  const targets = [...head, ...randomPicks];

  const failures = [];
  for (const src of targets) {
    const resolvedUrl = resolveActualImageUrl(src, siteOrigin);
    const result = await checkUrl(resolvedUrl);
    if (!result.ok) {
      failures.push({
        src,
        resolvedUrl,
        status: result.status,
        contentType: result.contentType,
        reason: `status=${result.status} content-type=${result.contentType}`,
      });
    }
  }
  return failures;
}

// Case Study: クライアント(CaseCard)は cases.json の thumbnail をそのまま next/image
// (unoptimized) の src にするため、表示対象(quarantined除外)の thumbnail が実URL。
// cases.json は新着順（配列先頭が最新。日付フィールドは無い）。
export function caseThumbnailSrcs(cases) {
  return cases.filter((c) => c && !c.quarantined && c.thumbnail).map((c) => c.thumbnail);
}

// 2026-07-19以降トップHTMLにimgが無い（クライアントfetch描画）ため、cases.jsonからsrcを作って検査する。
export async function checkCaseThumbnails(casesPath, siteOrigin, opts = {}) {
  let cases;
  try {
    cases = JSON.parse(fs.readFileSync(casesPath, "utf-8"));
    if (!Array.isArray(cases)) throw new Error("配列ではない");
  } catch (e) {
    return [{ src: null, resolvedUrl: null, reason: `cases.json 読み込み失敗: ${e.message}` }];
  }
  return checkThumbnailSrcs(caseThumbnailSrcs(cases), siteOrigin, { ...opts, notFoundReason: "cases.jsonに表示対象のthumbnailが0件" });
}
