// サイト全体の合言葉ゲート（純関数＋Web Crypto）。proxy.ts / api/unlock から使う。
// Vercel Hobby でも使える自前実装（有料の Password Protection は使わない）。
//
// Cookie の値は「固定ラベルの HMAC-SHA256（鍵=SITE_PASSPHRASE）」で、合言葉そのものは載せない。
// 合言葉を変えると全 Cookie が無効になる。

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

export async function gateCookieValue(passphrase: string): Promise<string> {
  return hmacHex(passphrase, GATE_LABEL);
}

/** 入力された合言葉が正しいか（双方を HMAC してから定時間比較）。 */
export async function passphraseMatches(input: string, passphrase: string): Promise<boolean> {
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
  /** process.env.SITE_PASSPHRASE */
  passphrase?: string | null;
  /** process.env.FAVORITES_SYNC_TOKEN */
  syncToken?: string | null;
  nodeEnv?: string | null;
};

export type GateDecision =
  | { action: "allow"; reason: "dev" | "exempt" | "bearer" | "cookie" }
  | { action: "redirect"; to: string }
  | { action: "deny"; status: 401; error: string };

function looksLikeNavigation(pathname: string, method: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  if (pathname.startsWith("/api/")) return false;
  const last = pathname.split("/").pop() ?? "";
  return !last.includes("."); // 拡張子付き（画像など）は 401、ページ遷移は /unlock へ
}

export async function decideGate(input: GateInput): Promise<GateDecision> {
  const passphrase = input.passphrase || "";
  if (!passphrase && input.nodeEnv === "development") return { action: "allow", reason: "dev" };

  if (isExemptPath(input.pathname)) return { action: "allow", reason: "exempt" };

  const token = input.syncToken || "";
  if (token && input.authorization && timingSafeEqualStr(input.authorization, `Bearer ${token}`)) {
    return { action: "allow", reason: "bearer" };
  }

  if (passphrase) {
    const cookie = parseCookie(input.cookieHeader, GATE_COOKIE);
    if (cookie && timingSafeEqualStr(cookie, await gateCookieValue(passphrase))) {
      return { action: "allow", reason: "cookie" };
    }
  }

  if (looksLikeNavigation(input.pathname, input.method)) {
    const next = safeNextPath(input.pathname + (input.search ?? ""));
    return { action: "redirect", to: next === "/" ? "/unlock" : `/unlock?next=${encodeURIComponent(next)}` };
  }
  return { action: "deny", status: 401, error: "unauthorized" };
}
