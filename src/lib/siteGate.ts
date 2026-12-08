// サイト全体の合言葉ゲート（純関数＋Web Crypto）。proxy.ts / api/unlock から使う。
// Vercel Hobby でも使える自前実装（有料の Password Protection は使わない）。
//
// Cookie の値は「固定ラベルの HMAC-SHA256（鍵=SITE_PASSPHRASE）」で、合言葉そのものは載せない。
// 合言葉を変えると全 Cookie が無効になる。
//
// 【既定は無効（オプトイン）】環境変数 SITE_GATE が "on" のときだけゲートが働く。それ以外は全リクエスト allow。
// ゲートを戻すとき: Vercel の環境変数に SITE_GATE=on を足して再デプロイするだけ（SITE_PASSPHRASE も必要）。

export const GATE_COOKIE = "rm_gate";
export const GATE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
const GATE_LABEL = "researchman-site-gate-v1";

// 認証なしで通す経路。LINE・Studio・スクリプトが自前認証/署名で叩くものと、/unlock の描画に必要なもの。
const EXEMPT_EXACT = new Set([
  "/unlock",
  "/api/unlock",
  "/api/line-webhook",
  "/api/exhibition-intake",
  "/api/data-upload",
  "/favicon.ico",
  "/robots.txt",
  "/icon.svg",
  "/apple-icon.svg",
]);
const EXEMPT_PREFIX = ["/_next/static/"];

export function isExemptPath(pathname: string): boolean {
  if (EXEMPT_EXACT.has(pathname)) return true;
  return EXEMPT_PREFIX.some((p) => pathname.startsWith(p));
}

const enc = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hmacHex(key: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", k, enc.encode(message)));
}

/** 長さに依らず一定時間で比較（長さ差は先に吸収せず、長い方に合わせて走査する）。 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  const len = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < len; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** env の合言葉の前後空白・改行を除く（入力側は trim 済み。env に末尾改行が混じっても締め出されないように）。 */
export function normalizePassphrase(raw: string | null | undefined): string {
  return (raw ?? "").trim();
}

export async function gateCookieValue(passphrase: string): Promise<string> {
  return hmacHex(normalizePassphrase(passphrase), GATE_LABEL);
}

/** 入力された合言葉が正しいか（双方を HMAC してから定時間比較）。 */
export async function passphraseMatches(input: string, rawPassphrase: string): Promise<boolean> {
  const passphrase = normalizePassphrase(rawPassphrase);
  const [a, b] = await Promise.all([hmacHex(passphrase, `cmp:${input}`), hmacHex(passphrase, `cmp:${passphrase}`)]);
  return timingSafeEqualStr(a, b);
}

/** 解錠後の遷移先: 同一オリジンの相対パスだけ許可。それ以外は "/"。 */
export function safeNextPath(raw: string | null | undefined): string {
  if (!raw || raw.length > 2000) return "/";
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return "/";
  if (/[\u0000-\u001f\u007f]/.test(raw)) return "/";
  const pathOnly = raw.split(/[?#]/)[0];
  if (pathOnly === "/unlock" || pathOnly.startsWith("/api/")) return "/";
  return raw;
}

export function parseCookie(header: string | null | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export type GateInput = {
  pathname: string;
  search?: string;
  method: string;
  cookieHeader?: string | null;
  authorization?: string | null;
  /** process.env.SITE_GATE（"on" のときだけゲート有効。未設定・それ以外はゲート無し） */
  gate?: string | null;
  /** process.env.SITE_PASSPHRASE */
  passphrase?: string | null;
  /** process.env.FAVORITES_SYNC_TOKEN */
  syncToken?: string | null;
  nodeEnv?: string | null;
  /** 現在時刻（unix秒）。テスト用。省略時は Date.now() */
  nowSec?: number;
  /** リクエストの Accept ヘッダ */
  accept?: string | null;
  /** リクエストの Sec-Fetch-Mode ヘッダ */
  secFetchMode?: string | null;
};

export type GateDecision =
  | { action: "allow"; reason: "gate-off" | "dev" | "exempt" | "bearer" | "cookie" | "signed-image" }
  | { action: "redirect"; to: string }
  | { action: "deny"; status: 401; error: string };

function looksLikeNavigation(pathname: string, method: string, accept?: string | null, secFetchMode?: string | null): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  if (pathname.startsWith("/api/")) return false;
  // ブラウザのページ遷移なら /unlock へ。画像・JSON の取得（<img>・fetch）は 401 のまま。
  if (secFetchMode) return secFetchMode === "navigate";
  if (accept) return accept.toLowerCase().includes("text/html");
  // ヘッダが無いクライアントだけ従来の拡張子判定（拡張子付きは 401）
  const last = pathname.split("/").pop() ?? "";
  return !last.includes(".");
}

// ── 署名付き画像URL（LINE等の外部サーバが画像を取りに来るための抜け道） ─────────────
// /thumbnails* だけ、?exp=<unix秒>&sig=<HMAC-SHA256(鍵=FAVORITES_SYNC_TOKEN, `${path}|${exp}`)> があれば通す。
// 署名の発行側は scripts/lib/image-sign.mjs（Studio も同じものを使う）。
export const SIGNED_IMAGE_PREFIXES = ["/thumbnails/", "/thumbnails-sm/", "/thumbnails-graph/"];
export const SIGNED_IMAGE_MAX_AHEAD_SECONDS = 7 * 24 * 60 * 60;

export async function signedImageOk(
  pathname: string,
  search: string | undefined,
  method: string,
  token: string,
  nowSec: number,
): Promise<boolean> {
  if (!token || (method !== "GET" && method !== "HEAD")) return false;
  if (!SIGNED_IMAGE_PREFIXES.some((p) => pathname.startsWith(p))) return false;
  const q = new URLSearchParams(search ?? "");
  const expRaw = q.get("exp");
  const sig = q.get("sig");
  if (!expRaw || !sig || !/^\d{1,12}$/.test(expRaw) || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const exp = Number(expRaw);
  if (exp <= nowSec || exp > nowSec + SIGNED_IMAGE_MAX_AHEAD_SECONDS) return false;
  // 発行側はURLのpathname（%エンコード済み）に署名する。ランタイムがデコード済みで渡す場合に備え両方試す。
  let decoded = pathname;
  try {
    decoded = decodeURI(pathname);
  } catch {}
  const candidates = decoded === pathname ? [pathname] : [pathname, decoded];
  let ok = false;
  for (const p of candidates) {
    if (timingSafeEqualStr(sig, await hmacHex(token, `${p}|${exp}`))) ok = true;
  }
  return ok;
}

export async function decideGate(input: GateInput): Promise<GateDecision> {
  if ((input.gate ?? "").trim() !== "on") {
    // ゲート無効。残存する /unlock へのリンク・ブックマークは next か / へ逃がす。
    if (input.pathname === "/unlock") {
      return { action: "redirect", to: safeNextPath(new URLSearchParams(input.search ?? "").get("next")) };
    }
    return { action: "allow", reason: "gate-off" };
  }

  const passphrase = normalizePassphrase(input.passphrase);
  if (!passphrase && input.nodeEnv === "development") return { action: "allow", reason: "dev" };

  if (isExemptPath(input.pathname)) return { action: "allow", reason: "exempt" };

  const token = (input.syncToken || "").trim();
  if (token && input.authorization && timingSafeEqualStr(input.authorization, `Bearer ${token}`)) {
    return { action: "allow", reason: "bearer" };
  }

  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  if (await signedImageOk(input.pathname, input.search, input.method, token, nowSec)) {
    return { action: "allow", reason: "signed-image" };
  }

  if (passphrase) {
    const cookie = parseCookie(input.cookieHeader, GATE_COOKIE);
    if (cookie && timingSafeEqualStr(cookie, await gateCookieValue(passphrase))) {
      return { action: "allow", reason: "cookie" };
    }
  }

  if (looksLikeNavigation(input.pathname, input.method, input.accept, input.secFetchMode)) {
    const next = safeNextPath(input.pathname + (input.search ?? ""));
    return { action: "redirect", to: next === "/" ? "/unlock" : `/unlock?next=${encodeURIComponent(next)}` };
  }
  return { action: "deny", status: 401, error: "unauthorized" };
}
