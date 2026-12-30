// カード⇔詳細ページの「裏返し」遷移（View Transitions API / CSSのみで描画）。
// このファイルは純粋ヘルパー。DOM/ルーター結線は components/FlipBridge.tsx。
// 名前(view-transition-name)は遷移中の1要素にだけ付け、終わったら外す（全カードには付けない）。

export const FLIP_NAME = "case-hero";
export type Direction = "forward" | "back";
export type Mode = "flip" | "fade" | "none";

// 詳細URLの先頭 → 戻り先の一覧。カードの裏返しはこの組だけで起きる
const LISTS: Record<string, string> = { cases: "/", technology: "/technology", exhibition: "/exhibition" };

/** 詳細ページのURLなら、その id と一覧のパス。それ以外は null */
export function detailFromPath(pathname: string): { id: string; list: string } | null {
  const m = /^\/(cases|technology|exhibition)\/([^/]+)\/?$/.exec(pathname);
  if (!m) return null;
  let id = m[2];
  try {
    id = decodeURIComponent(id);
  } catch {}
  return { id, list: LISTS[m[1]] };
}

export function caseIdFromPath(pathname: string): string | null {
  const d = detailFromPath(pathname);
  return d?.list === LISTS.cases ? d.id : null;
}

/** 一覧→詳細=forward / 詳細→一覧=back。それ以外はnull（通常遷移） */
export function detectDirection(from: string | null, to: string): { dir: Direction; id: string } | null {
  if (!from) return null;
  const toDetail = detailFromPath(to);
  if (toDetail && from === toDetail.list) return { dir: "forward", id: toDetail.id };
  const fromDetail = detailFromPath(from);
  if (fromDetail && to === fromDetail.list) return { dir: "back", id: fromDetail.id };
  return null;
}

export function decideMode(o: { supported: boolean; reducedMotion: boolean; targetFound: boolean }): Mode {
  if (!o.supported || o.reducedMotion) return "none";
  return o.targetFound ? "flip" : "fade";
}

export function isPlainLeftClick(e: {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
}): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && !e.defaultPrevented;
}

export function assignName(el: HTMLElement | null): void {
  if (el) el.style.viewTransitionName = FLIP_NAME;
}

export function clearName(el: HTMLElement | null): void {
  if (el) el.style.viewTransitionName = "";
}

/** 締切までの残りms（負にならない） */
export function remaining(deadline: number, now: number): number {
  return Math.max(0, deadline - now);
}

/**
 * popstateの保留ゲート。遷移待機中に来た戻る/進むを「最新の1件だけ」覚え、
 * 旧画面スナップショット後に1回だけ再送する（URLとstateの食い違いを防ぐ）。
 * 再送後(release済み)は保留しない＝後続のpopstateはNextへそのまま渡す。
 */
export class PopGate<S> {
  private held = false;
  private latest: S | undefined;
  hold(state: S): void {
    this.held = true;
    this.latest = state;
  }
  /** 保留中なら最新stateで上書きして true（呼び出し側は伝播を止める） */
  intercept(state: S): boolean {
    if (!this.held) return false;
    this.latest = state;
    return true;
  }
  /** 再送用に最新stateを取り出し、保留を解除 */
  release(): S | undefined {
    const s = this.latest;
    this.held = false;
    this.latest = undefined;
    return s;
  }
  get isHeld(): boolean {
    return this.held;
  }
}

/** 一覧（/・/technology・/exhibition）から詳細へ進む時だけ保存対象。それ以外は null */
export function makeScrollRecord(pathname: string, id: string, y: number): string | null {
  if (!Object.values(LISTS).includes(pathname) || !Number.isFinite(y)) return null;
  return JSON.stringify({ id, y, path: pathname });
}

/** 保存レコードから y を取り出す。id・一覧のパスが合わなければ null */
export function parseScrollRecord(raw: string | null, id: string, list = LISTS.cases): number | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && v.id === id && v.path === list && typeof v.y === "number" && Number.isFinite(v.y) ? v.y : null;
  } catch {
    return null;
  }
}

/** 縦長の要素をビューポート大に切り詰める（スナップショットを画面サイズにし、今見えている範囲を写す）。scrollTopで表示位置を合わせる */
export type ClipTarget = {
  style: { position: string; inset: string; overflow: string };
  scrollTop: number;
};

export function clipToViewport(el: ClipTarget, scrollTop: number): void {
  el.style.position = "fixed";
  el.style.inset = "0";
  el.style.overflow = "hidden";
  el.scrollTop = scrollTop;
}

export function releaseClip(el: ClipTarget): void {
  el.style.position = "";
  el.style.inset = "";
  el.style.overflow = "";
}

/** 後始末でスクロールを元へ戻すか。成功時は旧詳細が切り離し済み(=戻さない)、中止時だけ接続中のまま残る */
export function shouldRestoreScrollOnCleanup(o: { hadClip: boolean; dir: Direction; oldY: number; oldConnected: boolean }): boolean {
  return o.hadClip && o.dir === "back" && o.oldY > 0 && o.oldConnected;
}

/** backで戻り先カードが見つからずフェードに落ちる時は、到着後にスクロール復元を当てる */
export function needsArrivalRestore(dir: Direction, targetFound: boolean): boolean {
  return dir === "back" && !targetFound;
}

/** スクロール保存の元。popstateは既にlocationが遷移先なので、遷移前パスと最後に知ったscrollYを使う */
export function scrollSaveSource(o: {
  viaPop: boolean;
  currentPath: string | null;
  locationPath: string;
  lastY: number;
  scrollY: number;
}): { path: string; y: number } {
  return o.viaPop ? { path: o.currentPath ?? o.locationPath, y: o.lastY } : { path: o.locationPath, y: o.scrollY };
}

/** popstate後のlocationが現在表示中のパスと違う時だけルート確定が起きる（同一パスなら待っても来ない） */
export function routeWillChange(currentPath: string | null, locationPath: string): boolean {
  return currentPath !== locationPath;
}