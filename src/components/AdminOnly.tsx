"use client";

import type { ReactNode } from "react";
import { useAdmin } from "@/hooks/useAdmin";

// 管理者モードの端末にだけ子要素を出す（一般訪問者には何も描画しない）
export default function AdminOnly({ children }: { children: ReactNode }) {
  const { isAdmin } = useAdmin();
  return isAdmin ? <>{children}</> : null;
}
