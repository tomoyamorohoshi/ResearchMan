// 「どのゴミ箱 id 集合を画面に使うか」の判定（純関数）。
// - 管理者: 端末の localStorage（サーバと同期済み・従来どおり）。復元・一覧もこれで動く。
// - 一般: 公開エンドポイント /api/trash-ids のサーバ側 id（読み取り専用。端末の値は使わない）。
export type TrashViewInput = {
  isAdmin: boolean;
  local: ReadonlySet<string>;
  localMounted: boolean;
  server: ReadonlySet<string>;
  serverLoaded: boolean;
};

export function selectTrashView(i: TrashViewInput): { trashed: ReadonlySet<string>; mounted: boolean } {
  if (i.isAdmin) return { trashed: i.local, mounted: i.localMounted };
  return { trashed: i.server, mounted: i.serverLoaded };
}
