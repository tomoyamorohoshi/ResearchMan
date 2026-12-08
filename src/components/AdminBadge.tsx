"use client";

import Link from "next/link";
import { useAdmin } from "@/hooks/useAdmin";

// 管理者モード中だけ右下に出す小さな目印。ログアウトはPOST（リンク踏ませで勝手に外されにくくする）
export default function AdminBadge() {
  const { isAdmin } = useAdmin();
  if (!isAdmin) return null;
  return (
    <div className="fixed bottom-2 right-2 z-[60] flex items-center gap-2 rounded bg-neutral-900/90 px-2 py-1 text-[10px] tracking-widest text-white">
      <Link href="/admin" className="font-bold uppercase hover:underline">
        管理者
      </Link>
      <form method="post" action="/api/admin/logout">
        <button type="submit" className="underline hover:no-underline">
          ログアウト
        </button>
      </form>
    </div>
  );
}
