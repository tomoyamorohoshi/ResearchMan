"use client";

// 管理者モードの状態（クライアント側の表示用）。本当の判定はサーバ（/api/admin/status と各書き込みAPI）。
// HttpOnly Cookie は JS から読めないので、ページ読み込み後に1回 /api/admin/status を叩いて知る。
// 取得前・失敗時は「一般」扱い（操作UIを出さない側に倒す）。
import { useSyncExternalStore } from "react";

type AdminState = { isAdmin: boolean; ready: boolean };

let state: AdminState = { isAdmin: false, ready: false };
const SERVER_STATE: AdminState = { isAdmin: false, ready: false };
const listeners = new Set<() => void>();
let started = false;

function set(next: AdminState) {
  state = next;
  for (const l of listeners) l();
}

export function getAdminState(): AdminState {
  return state;
}

export function subscribeAdmin(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function refreshAdminStatus(): Promise<void> {
  return fetch("/api/admin/status", { cache: "no-store", credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .then((j: { admin?: unknown } | null) => set({ isAdmin: j?.admin === true, ready: true }))
    .catch(() => set({ isAdmin: false, ready: true }));
}

function ensureStarted() {
  if (started || typeof window === "undefined") return;
  started = true;
  void refreshAdminStatus();
}

export function useAdmin(): AdminState {
  const s = useSyncExternalStore(
    (cb) => {
      ensureStarted();
      return subscribeAdmin(cb);
    },
    getAdminState,
    () => SERVER_STATE,
  );
  return s;
}
