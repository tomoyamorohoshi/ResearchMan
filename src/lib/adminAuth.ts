// 管理者モードの判定（純関数＋Web Crypto）。API ルートから使う。
//
// 一般公開サイトで「オーナーだけ」が書き込み・お気に入り/ゴミ箱の一覧を使えるようにする仕組み。
// - /admin で SITE_PASSPHRASE を入れると、HttpOnly の Cookie（rm_admin）を約400日発行する。
// - Cookie の値は「固定ラベルの HMAC-SHA256（鍵=SITE_PASSPHRASE）」。合言葉そのものは載せない。
//   ラベルはサイトゲート（rm_gate）と別なので、ゲートの Cookie 値では管理者になれない。
// - 合言葉を変えると全 Cookie が無効になる。合言葉が未設定なら誰も管理者になれない。
// - サーバ間通信（Studio・週次ジョブ）は従来どおり Bearer FAVORITES_SYNC_TOKEN。
import { hmacHex, normalizePassphrase, parseCookie, timingSafeEqualStr, GATE_MAX_AGE_SECONDS } from "./siteGate";
import type { FavoritesData } from "./favoritesMerge";

export const ADMIN_COOKIE = "rm_admin";
export const ADMIN_MAX_AGE_SECONDS = GATE_MAX_AGE_SECONDS;
const ADMIN_LABEL = "researchman-admin-mode-v1";

export async function adminCookieValue(passphrase: string): Promise<string> {
  // 鍵が空だと HMAC 不可（かつ偽造の足掛かりになる）ので空文字を返す。isAdminRequest は空の合言葉を先に弾く。
  if (!normalizePassphrase(passphrase)) return "";
  return hmacHex(normalizePassphrase(passphrase), ADMIN_LABEL);
}

export type AdminCheckInput = {
  cookieHeader?: string | null;
  authorization?: string | null;
  /** process.env.SITE_PASSPHRASE */
  passphrase?: string | null;
  /** process.env.FAVORITES_SYNC_TOKEN */
  syncToken?: string | null;
};

/** 認証できた手段を返す。どちらでもなければ null。 */
export async function isAdminRequest(input: AdminCheckInput): Promise<"cookie" | "bearer" | null> {
  const token = (input.syncToken ?? "").trim();
  if (token && input.authorization && timingSafeEqualStr(input.authorization, `Bearer ${token}`)) return "bearer";

  const passphrase = normalizePassphrase(input.passphrase);
  if (passphrase) {
    const cookie = parseCookie(input.cookieHeader, ADMIN_COOKIE);
    if (cookie && timingSafeEqualStr(cookie, await adminCookieValue(passphrase))) return "cookie";
  }
  return null;
}

/** UI の管理者モードは Cookie のみ（Bearer はサーバ間通信用）。 */
export async function isAdminCookie(input: Omit<AdminCheckInput, "authorization" | "syncToken">): Promise<boolean> {
  return (await isAdminRequest(input)) === "cookie";
}

/** サーバコンポーネント用: next/headers の cookies() 相当（get(name) を持つもの）から管理者判定。 */
export async function isAdminFromCookieJar(
  jar: { get(name: string): { value: string } | undefined },
  passphrase: string | undefined,
): Promise<boolean> {
  const c = jar.get(ADMIN_COOKIE);
  if (!c) return false;
  return isAdminCookie({ cookieHeader: `${ADMIN_COOKIE}=${c.value}`, passphrase });
}

export function buildAdminSetCookie(value: string) {
  return {
    name: ADMIN_COOKIE,
    value,
    options: {
      httpOnly: true,
      secure: true,
      sameSite: "lax" as const,
      path: "/",
      maxAge: ADMIN_MAX_AGE_SECONDS,
    },
  };
}

/** ログイン失敗時の待ち時間（ms）。連続失敗回数で倍々に増え、上限で頭打ち。 */
/**
 * 状態を変えるPOST（login/logout）の CSRF 対策。ブラウザが付ける Sec-Fetch-Site / Origin で
 * 同一サイトか判定する。どちらも無い（非ブラウザ）場合は許可（ブラウザの他サイトPOSTは必ずOriginを付ける）。
 */
export function isSameSiteRequest(h: { origin: string | null; secFetchSite: string | null; host: string | null }): boolean {
  if (h.secFetchSite) return h.secFetchSite === "same-origin" || h.secFetchSite === "none";
  if (h.origin === null) return true;
  try {
    return !!h.host && new URL(h.origin).host === h.host;
  } catch {
    return false;
  }
}

export function failureDelayMs(consecutiveFailures: number): number {
  const n = Math.max(1, Math.min(Math.floor(consecutiveFailures) || 1, 20));
  return Math.min(1000 * 2 ** (n - 1), 3000);
}

/** ゴミ箱 Blob（tombstone 付き）から「今ゴミ箱にある id」だけを取り出す。 */
export function trashedIdsOf(data: FavoritesData): string[] {
  return Object.entries(data.items)
    .filter(([, v]) => v.fav)
    .map(([id]) => id);
}
