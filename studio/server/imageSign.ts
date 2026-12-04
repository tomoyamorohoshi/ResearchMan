// LINE等の外部サーバに渡す画像URLへ署名を付ける（本番は合言葉ゲートで閉じているため）。
// 鍵は ~/.researchman-favsync.json の token（= Vercel の FAVORITES_SYNC_TOKEN）。無ければ無署名のまま返す。
import { loadFavSyncConfig } from "./pipeline/ideaFavorites.js";
import { signImageUrlWithToken } from "../../scripts/lib/image-sign.mjs";

export async function signImageUrl(url: string): Promise<string> {
  const cfg = await loadFavSyncConfig();
  return cfg ? signImageUrlWithToken(url, cfg.token.trim()) : url;
}
