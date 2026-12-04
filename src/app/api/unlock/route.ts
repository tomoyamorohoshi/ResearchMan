import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { GATE_COOKIE, normalizePassphrase, GATE_MAX_AGE_SECONDS, gateCookieValue, passphraseMatches, safeNextPath } from "@/lib/siteGate";

export async function POST(request: NextRequest) {
  const form = await request.formData().catch(() => null);
  const input = form?.get("passphrase");
  const next = safeNextPath(typeof form?.get("next") === "string" ? (form?.get("next") as string) : null);
  const passphrase = normalizePassphrase(process.env.SITE_PASSPHRASE);

  const back = (error: string) => {
    const u = new URL("/unlock", request.url);
    u.searchParams.set("error", error);
    if (next !== "/") u.searchParams.set("next", next);
    return NextResponse.redirect(u, 303);
  };

  if (!passphrase) return back("unconfigured");
  if (typeof input !== "string" || !(await passphraseMatches(input.trim(), passphrase))) return back("1");

  const res = NextResponse.redirect(new URL(next, request.url), 303);
  res.cookies.set(GATE_COOKIE, await gateCookieValue(passphrase), {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: GATE_MAX_AGE_SECONDS,
  });
  res.headers.set("Cache-Control", "no-store");
  return res;
}
