import type { Metadata } from "next";
import Link from "next/link";
import AdminOnly from "@/components/AdminOnly";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "ResearchMan — 管理者", robots: { index: false, follow: false } };

export default async function AdminPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-sm flex-col justify-center gap-4 px-4">
      <h1 className="text-xl font-bold">ResearchMan 管理者</h1>

      <AdminOnly>
        <section className="flex flex-col gap-3" aria-label="管理者メニュー">
          <p className="text-sm">この端末は管理者モードです。</p>
          <ul className="list-disc pl-5 text-sm">
            <li>
              <Link href="/" className="underline">
                事例一覧（Saved / Trash ボタンで お気に入り・ゴミ箱一覧）
              </Link>
            </li>
            <li>
              <Link href="/technology" className="underline">
                Technology（Saved）
              </Link>
            </li>
            <li>
              <Link href="/exhibition" className="underline">
                Exhibition（Saved / Trash）
              </Link>
            </li>
            <li>
              <Link href="/ideas" className="underline">
                Ideas（Trash）
              </Link>
            </li>
          </ul>
          <form method="post" action="/api/admin/logout">
            <button type="submit" className="rounded border border-neutral-400 px-3 py-2 text-sm">
              ログアウト
            </button>
          </form>
        </section>
      </AdminOnly>

      {/* 未ログイン時のログインフォーム。管理者モードの端末では下のフォームは不要だが、
          別の合言葉での再ログイン用に残しても害はないため常時表示する */}
      <form method="post" action="/api/admin/login" className="flex flex-col gap-3">
        <label htmlFor="passphrase" className="text-sm">
          合言葉
        </label>
        <input
          id="passphrase"
          name="passphrase"
          type="password"
          autoComplete="current-password"
          required
          aria-describedby={error ? "admin-error" : undefined}
          aria-invalid={error ? true : undefined}
          className="rounded border border-neutral-400 bg-transparent px-3 py-2"
        />
        {error === "unconfigured" ? (
          <p id="admin-error" role="alert" className="text-sm text-red-600">
            管理者用の合言葉がサーバに設定されていません。
          </p>
        ) : error ? (
          <p id="admin-error" role="alert" className="text-sm text-red-600">
            合言葉が違います。もう一度入力してください。
          </p>
        ) : null}
        <button type="submit" className="rounded bg-neutral-900 px-3 py-2 text-white dark:bg-neutral-100 dark:text-neutral-900">
          管理者モードに入る
        </button>
      </form>
    </main>
  );
}
