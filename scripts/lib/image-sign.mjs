// 署名付き画像URLの発行（検証側は src/lib/siteGate.ts の signedImageOk）。
// sig = HMAC-SHA256(鍵=FAVORITES_SYNC_TOKEN, `${pathname}|${exp}`) の hex。exp は unix 秒（最大7日先）。
// 対象は /thumbnails/ /thumbnails-sm/ /thumbnails-graph/ のみ。それ以外のURLは無変更で返す。
import crypto from "crypto";

const SIGNED_PREFIXES = ["/thumbnails/", "/thumbnails-sm/", "/thumbnails-graph/"];
export const DEFAULT_TTL_SECONDS = 6 * 24 * 60 * 60; // LINEの吹き出しは後から見返されるため長め（上限7日）

/** @param {string} url @param {string} token @param {{nowSec?:number, ttlSec?:number}} [opts] */
export function signImageUrlWithToken(url, token, opts = {}) {
  if (!token) return url;
  let u;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if (!SIGNED_PREFIXES.some((p) => u.pathname.startsWith(p))) return url;
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const ttl = Math.min(opts.ttlSec ?? DEFAULT_TTL_SECONDS, 7 * 24 * 60 * 60 - 60);
  const exp = now + ttl;
  const sig = crypto.createHmac("sha256", token).update(`${u.pathname}|${exp}`).digest("hex");
  u.searchParams.set("exp", String(exp));
  u.searchParams.set("sig", sig);
  return u.toString();
}
