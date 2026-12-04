// JS描画ページ向け: Playwright（インストール済みの Chrome）でページを描画し、画像候補URLを返す。
// 禁止ホスト（BLOCKED/UNCONFIRMED/YouTube）へのリクエストは route で遮断する（ナビゲーション・サブリソース・リダイレクト全て）。
// 返す候補は優先順: og:image → twitter:image → 描画後DOMで最大の <img>（表示面積順、小物は除外）。
import { isImageUseForbidden } from "./image-source-policy.mjs";

let browserPromise = null;
async function getBrowser() {
  if (!browserPromise) {
    browserPromise = import("playwright").then(({ chromium }) => chromium.launch({ channel: "chrome", headless: true }));
  }
  return browserPromise;
}
export async function closeRenderer() {
  if (!browserPromise) return;
  const b = await browserPromise.catch(() => null);
  browserPromise = null;
  if (b) await b.close().catch(() => {});
}

/** 絶対URL化 + http(s) のみ + 禁止ホスト除外 + 重複除去。 */
export function filterImageCandidates(list, baseUrl) {
  const out = [];
  for (const raw of list || []) {
    if (!raw || typeof raw !== "string" || raw.startsWith("data:")) continue;
    let abs;
    try { abs = new URL(raw, baseUrl).toString(); } catch { continue; }
    if (!/^https?:/.test(abs) || isImageUseForbidden(abs) || out.includes(abs)) continue;
    out.push(abs);
  }
  return out;
}

/** @returns {Promise<string[]>} 画像URL候補（空配列=取得不能）。 */
export async function renderPageImages(url, { timeoutMs = 25000, maxImgs = 3 } = {}) {
  if (isImageUseForbidden(url)) return [];
  let ctx;
  try {
    const browser = await getBrowser();
    ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, locale: "en-US" });
    await ctx.route("**/*", (route) => {
      const u = route.request().url();
      if (isImageUseForbidden(u)) return route.abort();
      const t = route.request().resourceType();
      if (t === "font" || t === "media") return route.abort(); // 帯域節約（画像・CSS・JSは通す）
      return route.continue();
    });
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
    if (isImageUseForbidden(page.url())) return []; // 最終URLが禁止ホスト
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
    await page.waitForTimeout(800);
    const found = await page.evaluate((limit) => {
      const meta = (sel) => Array.from(document.querySelectorAll(sel)).map((e) => e.getAttribute("content")).filter(Boolean);
      const imgs = Array.from(document.images)
        .map((i) => ({ src: i.currentSrc || i.src, area: (i.naturalWidth || 0) * (i.naturalHeight || 0), w: i.naturalWidth || 0 }))
        .filter((i) => i.src && i.w >= 400)
        .sort((a, b) => b.area - a.area)
        .slice(0, limit)
        .map((i) => i.src);
      return [...meta('meta[property="og:image"], meta[property="og:image:url"]'), ...meta('meta[name="twitter:image"], meta[property="twitter:image"]'), ...imgs];
    }, maxImgs);
    return filterImageCandidates(found, page.url());
  } catch (e) {
    console.log(`[render] 失敗 ${url}: ${String(e?.message || e).slice(0, 120)}`);
    return [];
  } finally {
    await ctx?.close().catch(() => {});
  }
}
