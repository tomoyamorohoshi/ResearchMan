// 管理者ログイン。/admin のフォームから合言葉（SITE_PASSPHRASE）を受け取り、Cookie を発行する。
// 合言葉は環境変数からだけ読み、ログ・レスポンスには出さない。
// 総当たり対策: 失敗するたびに待たせる（同一 IP の連続失敗で倍々。インスタンス内メモリの best effort）。
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { normalizePassphrase, passphraseMatches } from "@/lib/siteGate";
import { adminCookieValue, buildAdminSetCookie, failureDelayMs, isSameSiteRequest } from "@/lib/adminAuth";

export const dynamic = "force-dynamic";

const failures = new Map<string, { n: number; at: number }>();
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

function clientKey(request: NextRequest): string {
  const xff = request.headers.get("x-forwarded-for") ?? "";
  return xff.split(",")[0]?.trim() || "unknown";
}

function noteFailure(key: string): number {
  const now = Date.now();
  if (failures.size > 500) {
    for (const [k, v] of failures) if (now - v.at > FAILURE_WINDOW_MS) failures.delete(k);
  }
  const prev = failures.get(key);
  const n = prev && now - prev.at < FAILURE_WINDOW_MS ? prev.n + 1 : 1;
  failures.set(key, { n, at: now });
  return n;
}

function forbidCrossSite(request: NextRequest): NextResponse | null {
  const ok = isSameSiteRequest({
    origin: request.headers.get("origin"),
    secFetchSite: request.headers.get("sec-fetch-site"),
    host: request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? request.nextUrl.host,
  });
  return ok ? null : new NextResponse("Forbidden", { status: 403, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest) {
  const blocked = forbidCrossSite(request);
  if (blocked) return blocked;
  const form = await request.formData().catch(() => null);
  const input = form?.get("passphrase");
  const passphrase = normalizePassphrase(process.env.SITE_PASSPHRASE);

  const back = (error: string) => {
    const u = new URL("/admin", request.url);
    u.searchParams.set("error", error);
    const res = NextResponse.redirect(u, 303);
    res.headers.set("Cache-Control", "no-store");
    return res;
  };

  if (!passphrase) return back("unconfigured");

  const key = clientKey(request);
  if (typeof input !== "string" || !(await passphraseMatches(input.trim(), passphrase))) {
    const n = noteFailure(key);
    await new Promise((r) => setTimeout(r, failureDelayMs(n)));
    return back("1");
  }

  failures.delete(key);
  const res = NextResponse.redirect(new URL("/admin", request.url), 303);
  const c = buildAdminSetCookie(await adminCookieValue(passphrase));
  res.cookies.set(c.name, c.value, c.options);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
