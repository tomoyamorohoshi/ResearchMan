// 事例詳細ページの管理者ボタン（★・ゴミ箱）の表示判定（純関数）。
// 非管理者、または判定・読み込みが終わるまでは null（何も描画しない）。
export type CaseAdminViewInput = {
  id: string;
  isAdmin: boolean;
  ready: boolean;
  favorites: ReadonlySet<string>;
  favoritesMounted: boolean;
  trashed: ReadonlySet<string>;
  trashMounted: boolean;
};

export function selectCaseAdminView(i: CaseAdminViewInput): { isFavorite: boolean; isTrashed: boolean } | null {
  if (!i.ready || !i.isAdmin || !i.favoritesMounted || !i.trashMounted) return null;
  return { isFavorite: i.favorites.has(i.id), isTrashed: i.trashed.has(i.id) };
}
