// 管理者モードかどうか。HttpOnly Cookie は JS から読めないので、UI はこの API で知る。
// 判定はサーバ側（Cookie の HMAC 検証）。Bearer はサーバ間通信用なので UI の管理者扱いにしない。
import type { NextRequest } from "next/server";
import { isAdminCookie } from "@/lib/adminAuth";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const admin = await isAdminCookie({
    cookieHeader: request.headers.get("cookie"),
    passphrase: process.env.SITE_PASSPHRASE,
  });
  return Response.json({ admin }, { headers: { "Cache-Control": "no-store" } });
}
