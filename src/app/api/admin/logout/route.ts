// 管理者ログアウト（Cookie を失効）。
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { ADMIN_COOKIE, isSameSiteRequest } from "@/lib/adminAuth";

export const dynamic = "force-dynamic";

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
  const res = NextResponse.redirect(new URL("/admin", request.url), 303);
  res.cookies.set(ADMIN_COOKIE, "", { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 0 });
  res.headers.set("Cache-Control", "no-store");
  return res;
}
