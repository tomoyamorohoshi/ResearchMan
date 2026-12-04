import type { Metadata } from "next";
import { safeNextPath } from "@/lib/siteGate";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "ResearchMan — 合言葉", robots: { index: false, follow: false } };

export default async function UnlockPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; next?: string }>;
}) {
  const { error, next } = await searchParams;
  const configured = !!process.env.SITE_PASSPHRASE?.trim();
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-sm flex-col justify-center gap-4 px-4">
      <h1 className="text-xl font-bold">ResearchMan</h1>
      {!configured ? (
        <p role="alert">このサイトはまだ設定されていません（合言葉が未設定です）。</p>
      ) : (
        <form method="post" action="/api/unlock" className="flex flex-col gap-3">
          <input type="hidden" name="next" value={safeNextPath(next)} />
          <label htmlFor="passphrase" className="text-sm">
            合言葉
          </label>
          <input
            id="passphrase"
            name="passphrase"
            type="password"
            autoComplete="current-password"
            required
            autoFocus
            aria-describedby={error ? "unlock-error" : undefined}
            aria-invalid={error ? true : undefined}
            className="rounded border border-neutral-400 bg-transparent px-3 py-2"
          />
          {error && (
            <p id="unlock-error" role="alert" className="text-sm text-red-600">
              合言葉が違います。もう一度入力してください。
            </p>
          )}
          <button type="submit" className="rounded bg-neutral-900 px-3 py-2 text-white dark:bg-neutral-100 dark:text-neutral-900">
            入る
          </button>
        </form>
      )}
    </main>
  );
}
