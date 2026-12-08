"use client";

// 一般公開の画面でゴミ箱の事例・アイデアを隠すための、サーバ側ゴミ箱 id（/api/trash-ids）。
// ページ読み込みごとに1回だけ取得してモジュールに保持する。失敗したら間隔をあけて数回だけ再試行し、
// それでも失敗なら空（隠さない側に倒れるが表示は壊さない）。
import { useSyncExternalStore } from "react";

type PublicTrash = { cases: Set<string>; ideas: Set<string>; loaded: boolean };

const EMPTY: PublicTrash = { cases: new Set(), ideas: new Set(), loaded: false };
let state: PublicTrash = EMPTY;
const listeners = new Set<() => void>();
let started = false;
// 再試行の間隔（最大3回。無限ループにしない）。
const RETRY_DELAYS_MS = [1500, 4000, 10000];

function ensureStarted() {
  if (started || typeof window === "undefined") return;
  started = true;
  const done = (cases: string[], ideas: string[]) => {
    state = { cases: new Set(cases), ideas: new Set(ideas), loaded: true };
    for (const l of listeners) l();
  };
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const attempt = (n: number) => {
    fetch("/api/trash-ids")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j: { cases?: unknown; ideas?: unknown } | null) => done(strs(j?.cases), strs(j?.ideas)))
      .catch(() => {
        if (n >= RETRY_DELAYS_MS.length) done([], []);
        else setTimeout(() => attempt(n + 1), RETRY_DELAYS_MS[n]);
      });
  };
  attempt(0);
}

export function usePublicTrash(): PublicTrash {
  return useSyncExternalStore(
    (cb) => {
      ensureStarted();
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    () => state,
    () => EMPTY,
  );
}
