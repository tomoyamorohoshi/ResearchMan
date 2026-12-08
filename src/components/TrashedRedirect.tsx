"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAdmin } from "@/hooks/useAdmin";
import { usePublicTrash } from "@/hooks/usePublicTrash";

// 詳細ページは静的生成のまま。一般訪問者がゴミ箱入りの事例を直接開いたら一覧へ戻す。
// 管理者は復元確認のため開けるままにする。
export default function TrashedRedirect({ id, to }: { id: string; to: string }) {
  const router = useRouter();
  const { isAdmin, ready } = useAdmin();
  const pub = usePublicTrash();
  const hide = ready && !isAdmin && pub.loaded && pub.cases.has(id);
  useEffect(() => {
    if (hide) router.replace(to);
  }, [hide, router, to]);
  return null;
}
