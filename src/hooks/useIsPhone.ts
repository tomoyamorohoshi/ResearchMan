"use client";

import { useSyncExternalStore } from "react";

const QUERY = "not all and (min-width: 48rem)";

function subscribe(onChange: () => void) {
  const mq = window.matchMedia(QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

// スマホ幅（Tailwind の max-md と同じ 48rem 未満）かどうか。サーバー描画と hydration の間は false
export function useIsPhone(): boolean {
  return useSyncExternalStore(subscribe, () => window.matchMedia(QUERY).matches, () => false);
}
