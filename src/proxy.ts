// サイト全体の合言葉ゲート（Next 16: middleware は proxy に改名）。判定は src/lib/siteGate.ts の純関数。
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { decideGate } from "@/lib/siteGate";

export async function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const decision = await decideGate({
    pathname,
    search,
    method: request.method,
    cookieHeader: request.headers.get("cookie"),
    authorization: request.headers.get("authorization"),
    gate: process.env.SITE_GATE,
    passphrase: process.env.SITE_PASSPHRASE,
    syncToken: process.env.FAVORITES_SYNC_TOKEN,
    nodeEnv: process.env.NODE_ENV,
    accept: request.headers.get("accept"),
    secFetchMode: request.headers.get("sec-fetch-mode"),
  });

  let res: NextResponse;
  if (decision.action === "allow") res = NextResponse.next();
  else if (decision.action === "redirect") res = NextResponse.redirect(new URL(decision.to, request.url));
  else res = NextResponse.json({ error: decision.error }, { status: decision.status });
  // X のカード取得にだけ検索よけを付けない（next.config.ts の headers と同じ条件）
  if (!request.headers.get("user-agent")?.includes("Twitterbot")) res.headers.set("X-Robots-Tag", "noindex, nofollow");
  return res;
}
